import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
// How to recognise the text of each license used by a source.
const licenseText: Record<string, RegExp> = {
  "CC0-1.0": /CC0 1\.0 Universal/,
  MIT: /Permission is hereby granted, free of charge/,
  "BSD-3-Clause": /BSD 3-Clause License[\s\S]*Copyright[\s\S]*Neither the name/,
};

it("names every filter source in NOTICE and ships its license text", async () => {
  const { sources, presets } = JSON.parse(await read("filters/sources.json")) as {
    sources: Record<string, { url: string; license: string }>;
    presets: Record<string, string[]>;
  };
  const notice = await read("filters/NOTICE");
  const files = await readdir(new URL("../filters/licenses", import.meta.url));
  const texts = new Map<string, string>();
  for (const file of files) texts.set(file, await read(`filters/licenses/${file}`));

  expect(Object.keys(sources).length).toBeGreaterThan(0);
  for (const [id, { url, license }] of Object.entries(sources)) {
    const repository = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\//)?.[1];
    expect(repository, `${id} is not a GitHub source`).toBeDefined();
    expect(notice.split("\n"), id).toContain(`https://github.com/${repository}`);

    // Every preset that uses a source has its own license file, except that strict contains standard.
    const prefix = presets.standard.includes(id) ? "standard-" : "strict-";
    const pattern = licenseText[license];
    expect(pattern, `${id}: unknown license ${license}`).toBeDefined();
    const matching = files.filter(
      (file) => file.startsWith(prefix) && pattern.test(texts.get(file) ?? ""),
    );
    expect(matching, `${id}: no ${license} text`).not.toEqual([]);
  }
});

it("links NOTICE to the bundled Public Suffix List revision", async () => {
  const link = /https:\/\/github\.com\/publicsuffix\/list\/blob\/[0-9a-f]{40}\/\S+/;
  const source = (await read("src/data/public-suffixes.ts")).match(link)?.[0];
  expect(source).toBeDefined();
  expect((await read("filters/NOTICE")).match(link)?.[0]).toBe(source);
  expect(await read("filters/licenses/psl-MPL-2.0.txt")).toMatch(/Mozilla Public License/);
});

it("publishes the package license, notices and license texts", async () => {
  const manifest = JSON.parse(await read("package.json"));
  expect(manifest.license).toBe("MIT");
  expect(await read("LICENSE")).toMatch(/^MIT License\n\nCopyright \(c\) 2026 bafilter contributors\n/);
  expect(manifest.files).toEqual(
    expect.arrayContaining(["LICENSE", "filters/NOTICE", "filters/licenses"]),
  );
  for (const file of manifest.files as string[]) {
    if (file.startsWith("src/") || file.startsWith("scripts/")) await read(file);
  }
});
