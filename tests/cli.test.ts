import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deserializeArtifact } from "../src/artifact.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));
let dir: string;
let out: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bafilter-cli-"));
  out = join(dir, "filter.bin");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  return new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [tsx, cli, ...args], (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
}
async function list(name: string, lines: string[]) {
  const file = join(dir, name);
  await writeFile(file, lines.join("\n"));
  return file;
}
async function withServer(body: string, action: (url: string) => Promise<void>) {
  const server = createServer((_, response) => response.end(body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server port");
    await action(`http://127.0.0.1:${address.port}/list.txt`);
  } finally {
    server.close();
  }
}
const domains = (count: number) => Array.from({ length: count }, (_, i) => `d${i}.test`);

it("skips invalid lines up to the default ratio and reports where they are", async () => {
  const source = await list("list.txt", ["# comment", "", "// comment", ...domains(99), "not valid"]);
  const result = await run("build", "--source", source, "--out", out);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("1 of 100 lines are invalid");
  expect(result.stderr).toContain(`${source}:103: not valid`);
  const filter = deserializeArtifact(await readFile(out));
  expect(filter.metadata.count).toBe(99);
  expect(filter.has("d98.test")).toBe(true);
  expect(await readdir(dir)).toEqual(expect.arrayContaining(["filter.bin", "list.txt"]));
  expect(await readdir(dir)).toHaveLength(2);
});

it("fails with the same detail above the ratio and keeps an existing output file", async () => {
  const source = await list("list.txt", [...domains(98), "bad one", "bad two"]);
  await writeFile(out, "previous");
  const result = await run("build", "--source", source, "--out", out);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("--max-invalid 0.01");
  expect(result.stderr).toContain("2 of 100 lines are invalid");
  expect(result.stderr).toContain(`${source}:99: bad one`);
  expect(result.stderr).toContain(`${source}:100: bad two`);
  expect(await readFile(out, "utf8")).toBe("previous");
  expect(await readdir(dir)).toHaveLength(2);

  expect((await run("build", "--source", source, "--max-invalid", "0.02", "--out", out)).code).toBe(0);
  expect(deserializeArtifact(await readFile(out)).metadata.count).toBe(98);
});

it("accepts exactly the given ratio and rejects every invalid line at zero", async () => {
  const bad = Array.from({ length: 29 }, () => "bad line");
  const source = await list("list.txt", [...domains(71), ...bad]);
  expect((await run("build", "--source", source, "--max-invalid=0.29", "--out", out)).code).toBe(0);

  const single = await list("single.txt", [...domains(999), "bad line"]);
  const strict = join(dir, "strict.bin");
  expect((await run("build", "--source", single, "--max-invalid=0", "--out", strict)).code).toBe(1);
  expect(await readdir(dir)).not.toContain("strict.bin");
});

it("applies the ratio to each source and shows the lines of the failing one", async () => {
  const large = await list("large.txt", [...domains(990), ...Array(8).fill("bad line")]);
  const broken = await list("broken.html", ["<html>", "</html>"]);
  const result = await run("build", "--source", large, "--source", broken, "--out", out);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("8 of 998 lines are invalid");
  expect(result.stderr).toContain(`${large}:995: bad line\n  ... and 3 more`);
  expect(result.stderr).not.toContain(`${large}:996:`);
  expect(result.stderr).toContain(`${broken}:1: <html>`);
  expect(await readdir(dir)).not.toContain("filter.bin");
});

it("escapes and truncates untrusted text from remote lists", async () => {
  const hostile = `\u001b]0;title\u0007\u009b31m\r‮ ${"x".repeat(5000)}TAIL`;
  await withServer(`a.test\n${hostile}\n`, async (url) => {
    const result = await run("build", "--source", url, "--out", out);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `${url}:2: \\u{1b}]0;title\\u{7}\\u{9b}31m\\u{d}\\u{202e}\\u{2028}xxx`,
    );
    expect(result.stderr).not.toMatch(/[^\P{Cc}\n]|[\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(result.stderr).not.toContain("TAIL");
    expect(result.stderr.length).toBeLessThan(500);
  });
});

it.each([
  ["an empty", ""],
  ["a comment-only", "# exported list\n\n  // no entries\n"],
])("rejects %s file or response next to a valid source", async (_name, body) => {
  const valid = await list("valid.txt", domains(100));
  const file = await list("second.txt", [body]);
  await writeFile(out, "previous");
  await withServer(body, async (url) => {
    for (const source of [file, url]) {
      const result = await run("build", "--source", valid, "--source", source, "--out", out);
      expect(result.code).toBe(1);
      expect(result.stderr.trim()).toBe(`Source has no domains: ${source}`);
      expect(await readFile(out, "utf8")).toBe("previous");
    }
  });
  expect(await readdir(dir)).toHaveLength(3);
});

it("accepts a source that only repeats domains from another one", async () => {
  const first = await list("first.txt", domains(3));
  const repeated = await list("repeated.txt", domains(2));
  const result = await run("build", "--source", first, "--source", repeated, "--out", out);
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(deserializeArtifact(await readFile(out)).metadata.count).toBe(3);
});

it("validates numeric options before reading any source", async () => {
  const missing = join(dir, "missing.txt");
  for (const value of ["", " ", "abc", "NaN", "-0.1", "1.1", "Infinity"]) {
    const result = await run("build", "--source", missing, `--max-invalid=${value}`, "--out", out);
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe("--max-invalid must be a number from 0 to 1");
  }
  for (const value of ["", "abc", "0", "1", "-1", "Infinity"]) {
    const result = await run("build", "--source", missing, `--fpr=${value}`, "--out", out);
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe("--fpr must be a number above 0 and below 1");
  }
  expect(await readdir(dir)).toEqual([]);
});

it("never writes a filter without any valid domain and documents its options", async () => {
  const source = await list("list.txt", ["bad line"]);
  const result = await run("build", "--source", source, "--max-invalid", "1", "--out", out);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Empty domain list");
  expect(await readdir(dir)).toEqual(["list.txt"]);
  const help = await run("--help");
  expect(help).toMatchObject({ code: 0, stderr: "" });
  expect(help.stdout).toContain("--max-invalid <ratio>");
});
