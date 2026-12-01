import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { artifactLine, deserializeArtifact, encodeArtifact, readArtifact } from "../src/artifact.js";
import { buildFilter } from "../src/build.js";
import { domainCandidates, normalizeDomain } from "../src/core/normalize.js";
import { applyRetention } from "./retention.js";

type Entry = { revision: number; sha256: string; size: number; count: number; builtAt: number };
type Preset = "standard" | "strict";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const config = JSON.parse(
  await readFile(new URL("../filters/sources.json", import.meta.url), "utf8"),
) as {
  sources: Record<string, { url: string; license: string }>;
  presets: Record<Preset, string[]>;
};
const overrides = JSON.parse(
  await readFile(new URL("../filters/overrides.json", import.meta.url), "utf8"),
) as { include: string[]; exclude: string[] };

function nameSet(lines: string[], minCount: number) {
  const names = new Set<string>();
  let invalid = 0,
    rows = 0;
  for (const line of lines) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    rows++;
    const name = normalizeDomain(value);
    if (name) names.add(name);
    else invalid++;
  }
  if (names.size < minCount || invalid > rows * 0.01)
    throw new Error("Source failed count or invalid-domain validation");
  return names;
}

function download(url: string) {
  return execFileSync(
    "curl",
    [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--retry",
      "3",
      "--max-time",
      "120",
      "--max-filesize",
      "33554432",
      url,
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
}

const out = resolve(process.argv[2] ?? "filter-artifacts", artifactLine);
await mkdir(out, { recursive: true });
const manifestFile = join(out, "manifest.json");
let previous: Partial<Record<Preset, Entry>> = {};
try {
  previous = JSON.parse(await readFile(manifestFile, "utf8"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const manifest = {} as Record<Preset, Entry>;
const sources = new Map<string, Set<string>>();
for (const [id, { url }] of Object.entries(config.sources)) {
  sources.set(id, nameSet(download(url).toString("utf8").split("\n"), 1000));
}

const scratch = await mkdtemp(join(tmpdir(), "baef-tranco-"));
try {
  const archive = join(scratch, "tranco.zip");
  const zip = download("https://tranco-list.eu/top-1m.csv.zip");
  await writeFile(archive, zip);
  const csv = execFileSync("unzip", ["-p", archive, "top-1m.csv"], {
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
  const ranked = csv
    .trimEnd()
    .split("\n")
    .map((line, index) => {
      const comma = line.indexOf(",");
      if (comma < 1 || Number(line.slice(0, comma)) !== index + 1)
        throw new Error("Unexpected Tranco ranks");
      return line.slice(comma + 1).trim();
    });
  if (ranked.length !== 1_000_000) throw new Error("Tranco audit requires the complete top-1M");
  console.log("Audit corpus: Tranco top-1M, DOI 10.14722/ndss.2019.23386, ZIP SHA-256", hash(zip));

  for (const preset of ["standard", "strict"] as const) {
    const names = new Set<string>();
    for (const id of config.presets[preset]) {
      const source = sources.get(id);
      if (!source) throw new Error(`Unknown source: ${id}`);
      for (const name of source) names.add(name);
    }
    for (const op of ["include", "exclude"] as const) {
      for (const value of overrides[op]) {
        const name = normalizeDomain(value);
        if (!name) throw new Error("Invalid override");
        if (op === "include") names.add(name);
        else names.delete(name);
      }
    }
    const old = previous[preset];
    if (names.size < 1000 || names.size > 1_000_000 || (old && names.size < old.count * 0.5))
      throw new Error("Unexpected preset count");
    // Compare with the last timestamp to avoid republishing identical filters every day.
    const opts = { builtAt: old?.builtAt ?? Date.now(), source: preset, auditDomains: ranked };
    let bytes = buildFilter(names, opts);
    if (old && hash(bytes) !== old.sha256) {
      const data = readArtifact(bytes);
      data.builtAt = Date.now();
      bytes = encodeArtifact(data);
    }
    const filter = deserializeArtifact(bytes);
    const review = new Set<string>();
    for (const name of names)
      if (!filter.has(name)) throw new Error("Built filter lost an input domain");
    for (let i = 0; i < ranked.length; i++) {
      const domain = normalizeDomain(ranked[i]);
      if (!domain) continue;
      for (const candidate of domainCandidates(domain)) {
        if (filter.has(candidate) !== names.has(candidate))
          throw new Error("Tranco exact-reference audit failed");
        if (i < 10_000 && names.has(candidate)) review.add(candidate);
      }
    }
    const sha256 = hash(bytes);
    await mkdir(join(out, preset), { recursive: true });
    await writeFile(join(out, preset, `${sha256}.bin`), bytes);
    const revision = old && old.sha256 === sha256 ? old.revision : (old?.revision ?? 0) + 1;
    manifest[preset] = {
      revision,
      sha256,
      size: bytes.length,
      count: names.size,
      builtAt: filter.metadata.builtAt,
    };
    console.log(
      preset,
      JSON.stringify({
        ...manifest[preset],
        delta: old ? names.size - old.count : null,
        reviewTop10k: [...review],
      }),
    );
  }
  await writeFile(`${manifestFile}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(`${manifestFile}.tmp`, manifestFile);
  const { retention, remove } = await applyRetention(out, manifest, Date.now());
  console.log("Superseded files: kept", Object.keys(retention).length, "deleted", remove.length);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
