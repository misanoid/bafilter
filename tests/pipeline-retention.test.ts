import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { applyRetention, planRetention, RETENTION_MS } from "../scripts/retention.js";

const now = 1_800_000_000_000;
const none = new Set<string>();

it("keeps superseded files for exactly 14 days after they stop being referenced", () => {
  expect(RETENTION_MS).toBe(14 * 86_400_000);
  const first = planRetention(["strict/a", "strict/b"], new Set(["strict/b"]), {}, now);
  expect(first).toEqual({ retention: { "strict/a": now }, remove: [] });
  const files = ["strict/a", "strict/b"];
  const current = new Set(["strict/b"]);
  const early = planRetention(files, current, first.retention, now + RETENTION_MS - 1);
  expect(early).toEqual({ retention: { "strict/a": now }, remove: [] });
  expect(planRetention(files, current, first.retention, now + RETENTION_MS)).toEqual({
    retention: {},
    remove: ["strict/a"],
  });
});

it("never deletes referenced files and restarts the period after they were current again", () => {
  const old = { "strict/a": now - 10 * RETENTION_MS };
  const current = planRetention(["strict/a"], new Set(["strict/a"]), old, now);
  expect(current).toEqual({ retention: {}, remove: [] });
  expect(planRetention(["strict/a"], none, current.retention, now + 1)).toEqual({
    retention: { "strict/a": now + 1 },
    remove: [],
  });
});

it("drops records of missing files and does not trust malformed or future timestamps", () => {
  expect(planRetention([], none, { "strict/gone": now }, now)).toEqual({ retention: {}, remove: [] });
  for (const value of [now + 1, null, "0", Number.NaN, -0.5]) {
    const previous = { "strict/a": value } as Record<string, number>;
    expect(planRetention(["strict/a"], none, previous, now)).toEqual({
      retention: { "strict/a": now },
      remove: [],
    });
  }
});

it("applies the plan only to the immutable files of an artifact line", async () => {
  const line = await mkdtemp(join(tmpdir(), "bafilter-retention-"));
  try {
    const name = (char: string) => `${char.repeat(64)}.bin`;
    await mkdir(join(line, "standard"));
    await mkdir(join(line, "strict"));
    // The same digest is current in one preset and superseded in the other.
    for (const file of [`standard/${name("a")}`, `strict/${name("a")}`, `strict/${name("b")}`])
      await writeFile(join(line, file), file);
    for (const file of ["manifest.json", "builder.sha", "strict/notes.bin", name("c")])
      await writeFile(join(line, file), file);
    const manifest = { standard: { sha256: "a".repeat(64) }, strict: { sha256: "b".repeat(64) } };
    const record = async () => JSON.parse(await readFile(join(line, "retention.json"), "utf8"));

    await applyRetention(line, manifest, now);
    expect(await record()).toEqual({ [`strict/${name("a")}`]: now });
    expect(await readdir(join(line, "strict"))).toContain(name("a"));

    const result = await applyRetention(line, manifest, now + RETENTION_MS);
    expect(result.remove).toEqual([`strict/${name("a")}`]);
    expect(await record()).toEqual({});
    expect((await readdir(join(line, "strict"))).sort()).toEqual([name("b"), "notes.bin"]);
    expect(await readdir(join(line, "standard"))).toEqual([name("a")]);
    expect(await readdir(line)).toEqual(
      expect.arrayContaining(["manifest.json", "builder.sha", name("c")]),
    );

    await writeFile(join(line, "retention.json"), "{");
    await expect(applyRetention(line, manifest, now)).rejects.toThrow();
  } finally {
    await rm(line, { recursive: true, force: true });
  }
});
