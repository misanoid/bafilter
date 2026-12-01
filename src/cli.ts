#!/usr/bin/env node
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { buildFilter } from "./build";
import { normalizeDomain } from "./core/domain";

const MAX_SHOWN = 5;

// Remote lists are untrusted: keep control, bidi and line separator characters out of the terminal.
function printable(text: string) {
  return text.replace(
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}

function parseNumber(name: string, value: string, expected: string, valid: (n: number) => boolean) {
  const result = value.trim() ? Number(value) : Number.NaN;
  if (!valid(result)) throw new Error(`--${name} must be a number ${expected}`);
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: "string", multiple: true },
      fpr: { type: "string" },
      "max-invalid": { type: "string", default: "0.01" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const usage = `bafilter build --source <file|url> [--source ...] [options] --out filter.bin

  --fpr <rate>           false positive rate, above 0 and below 1 (default 1e-9)
  --max-invalid <ratio>  share of invalid lines to skip in each source, from 0 to 1 (default 0.01)`;
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || positionals[0] !== "build" || !values.out || !values.source?.length)
    throw new Error(usage);
  const falsePositiveRate =
    values.fpr === undefined
      ? undefined
      : parseNumber("fpr", values.fpr, "above 0 and below 1", (n) => n > 0 && n < 1);
  const maxInvalid = parseNumber(
    "max-invalid",
    values["max-invalid"],
    "from 0 to 1",
    (n) => n >= 0 && n <= 1,
  );
  const domains = new Set<string>();
  for (const source of values.source) {
    let text: string;
    if (/^https?:\/\//i.test(source)) {
      const res = await fetch(source, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`Source responded with ${res.status}`);
      text = await res.text();
    } else text = await readFile(source, "utf8");
    // Checked per source, so that a large valid list cannot hide an empty or broken small one.
    const shown: string[] = [];
    let entries = 0;
    let invalid = 0;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const value = line.trim();
      if (!value || value.startsWith("#") || value.startsWith("//")) continue;
      entries++;
      const domain = normalizeDomain(value);
      if (domain) domains.add(domain);
      else {
        invalid++;
        if (shown.length < MAX_SHOWN) {
          const excerpt = value.length > 80 ? `${value.slice(0, 80)}...` : value;
          shown.push(printable(`${source}:${index + 1}: ${excerpt}`));
        }
      }
    }
    if (!entries) throw new Error(printable(`Source has no domains: ${source}`));
    if (!invalid) continue;
    if (invalid > shown.length) shown.push(`... and ${invalid - shown.length} more`);
    const detail = `${invalid} of ${entries} lines are invalid:\n  ${shown.join("\n  ")}`;
    if (invalid / entries > maxInvalid)
      throw new Error(`Source exceeds --max-invalid ${maxInvalid}: ${detail}`);
    console.error(`Skipped invalid lines: ${detail}`);
  }
  const bytes = buildFilter(domains, { falsePositiveRate });
  const staging = await mkdtemp(join(dirname(values.out), ".email-filter-"));
  try {
    const file = join(staging, "filter.bin");
    await writeFile(file, bytes);
    await rename(file, values.out);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
