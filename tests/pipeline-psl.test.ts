import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { publicSuffixRules } from "../src/data/public-suffixes.js";

const script = fileURLToPath(new URL("../scripts/update-psl.mjs", import.meta.url));
const revision = "0123456789abcdef0123456789abcdef01234567";
const many = Array.from({ length: 5000 }, (_, i) => `r${i}.test`);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bafilter-psl-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function list(icann: string[]) {
  return [
    `// COMMIT: ${revision}`,
    "// ===BEGIN ICANN DOMAINS===",
    ...icann,
    "// ===END ICANN DOMAINS===",
    "// ===BEGIN PRIVATE DOMAINS===",
    "github.io",
    "ddns.net",
    "// ===END PRIVATE DOMAINS===",
  ].join("\n");
}
async function generate(text: string) {
  const input = join(dir, "input.dat");
  const output = join(dir, "output.ts");
  await writeFile(input, text);
  const { status, stderr } = spawnSync(process.execPath, [script, input, output], { encoding: "utf8" });
  return { status, stderr, output };
}

it("bundles only the ICANN section", () => {
  const rules = publicSuffixRules.split("\n");
  expect(rules.length).toBeGreaterThan(5000);
  expect(rules).toEqual(expect.arrayContaining(["com", "co.uk", "*.ck", "!www.ck", "xn--p1ai"]));
  for (const suffix of ["github.io", "ddns.net", "blogspot.com", "cloudns.org"])
    expect(rules).not.toContain(suffix);
});

it("emits ICANN rules in ASCII together with the source revision", async () => {
  const { status, output } = await generate(list([...many, "// comment", "co.uk", "!www.ck", "*.рф"]));
  expect(status).toBe(0);
  const text = await readFile(output, "utf8");
  expect(text).toContain(`publicsuffix/list/blob/${revision}/public_suffix_list.dat`);
  expect(text).toContain(String.raw`r4999.test\nco.uk\n!www.ck\n*.xn--p1ai";`);
  expect(text).not.toContain("github.io");
  expect(text).not.toContain("ddns.net");
});

it("refuses incomplete or implausible lists without writing anything", async () => {
  const valid = list([...many, "co.uk"]);
  for (const [text, error] of [
    [valid.replace("// ===BEGIN ICANN DOMAINS===", ""), /Incomplete/],
    [valid.replace("// ===END ICANN DOMAINS===", ""), /Incomplete/],
    [valid.replace("// COMMIT", "// OTHER"), /Incomplete/],
    [list(["co.uk"]), /rule count: 1\b/],
    [list(Array.from({ length: 15_001 }, () => "co.uk")), /rule count: 15001/],
    [list(many), /section contents/],
    [list([...many, "co.uk", "github.io"]), /section contents/],
  ] as const) {
    const { status, stderr } = await generate(text);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(error);
    expect(await readdir(dir)).toEqual(["input.dat"]);
  }
});
