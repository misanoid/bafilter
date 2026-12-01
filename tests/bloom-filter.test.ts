import { performance } from "node:perf_hooks";
import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { artifactLine, deserializeArtifact, encodeArtifact, readArtifact } from "../src/artifact.js";
import { hash128, positions } from "../src/bloom/hash.js";
import { BloomFilter } from "../src/bloom/index.js";
import { buildFilter } from "../src/build.js";

const fixtureExact =
  "4241454601000100010000000000000000000700010000000700000000000000000045400000000000000000000000006669787475726506612e746573746def6cfb";
const fixtureBloom =
  "4241454601010101010000000500000003000700000000000000000000000000000045409a9999999999b93f0400000066697874757265001200000079c66cda";
const opts = { builtAt: 42, source: "fixture" };

it("matches fixed LE hash and probe vectors from the reference implementation", () => {
  expect(hash128("gmail.com")).toEqual([0xc1dc8555, 0xb86b86cc, 0xf3e96fff, 0x575e71b9]);
  expect(hash128("xn--bcher-kva.de")).toEqual([0x0ed3995f, 0x74e9cf6a, 0x35b11bb0, 0x91a9e88c]);
  expect(hash128("a.very-long-example.test")).toEqual([0x93a19a2a, 0x23306010, 0x3e197220, 0x0bb8b7b8]);
  const result: number[] = [];
  positions("gmail.com", 21566382, 6, (pos) => {
    result.push(pos);
    return true;
  });
  expect(result).toEqual([15800631, 11497735, 1319413, 9348029, 19975325, 20563096]);
});

it("preserves the v1 wire format for both kinds", () => {
  expect(artifactLine).toBe("v1-n1");
  expect(Buffer.from(buildFilter(["A.test.", "a.test"], opts)).toString("hex")).toBe(fixtureExact);
  for (const fixture of [fixtureExact, fixtureBloom]) {
    const bytes = Buffer.from(fixture, "hex");
    const filter = deserializeArtifact(bytes);
    expect(filter.has("a.test")).toBe(true);
    expect(filter.metadata).toMatchObject({ ...opts, count: 1 });
    expect(Buffer.from(encodeArtifact(readArtifact(bytes))).toString("hex")).toBe(fixture);
  }
  const bloom = BloomFilter.fromBase64(Buffer.from(fixtureBloom, "hex").toString("base64"));
  expect(bloom.has("a.test")).toBe(true);
  expect(bloom.toBase64()).toBe(Buffer.from(fixtureBloom, "hex").toString("base64"));
  expect(() => BloomFilter.deserialize(Buffer.from(fixtureExact, "hex"))).toThrow();
});

it("uses exact members through 1024 unique canonical names and Bloom from 1025", () => {
  const names = Array.from({ length: 1025 }, (_, i) => `d${i}.test`);
  for (const n of [1, 1024, 1025]) {
    const bytes = buildFilter(names.slice(0, n));
    const f = deserializeArtifact(bytes);
    expect(f.metadata.kind).toBe(n < 1025 ? "exact" : "bloom");
    expect(f.metadata.count).toBe(n);
    expect(names.slice(0, n).every((x) => f.has(x))).toBe(true);
    if (n < 1025) expect(f.has("absent.test")).toBe(false);
  }
  expect(buildFilter(names, { falsePositiveRate: 1e-5 }).length).toBeLessThan(
    buildFilter(names).length,
  );
  expect(() => buildFilter([])).toThrow();
  expect(() => buildFilter(["example.test"], { falsePositiveRate: 0 })).toThrow();
});

it("audits candidates individually and accepts unaligned input views and variable-length exceptions", () => {
  const names = Array.from({ length: 1025 }, (_, i) => `real${i}.test`);
  names.push("parent.test");
  const opts = { falsePositiveRate: 0.25, source: "pads" };
  const raw = deserializeArtifact(buildFilter(names, opts));
  const candidates = Array.from({ length: 100 }, (_, i) => `sub${i}.parent.test`);
  const fp = candidates.find((name) => raw.has(name));
  if (!fp) throw new Error("Expected a false positive at p=0.25");
  const bytes = buildFilter(names, { ...opts, auditDomains: [fp] });
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const namesEnd = 48 + header.getUint16(18, true) + header.getUint32(24, true);
  expect(header.getUint32(24, true) % 2).toBe(1);
  expect(namesEnd % 4).not.toBe(0);
  const shifted = new Uint8Array(bytes.length + 2);
  shifted.set(bytes, 1);
  const audited = deserializeArtifact(shifted.subarray(1, 1 + bytes.length));
  expect(audited.has(fp)).toBe(false);
  expect(audited.has("parent.test")).toBe(true);
  const publicFilter = BloomFilter.deserialize(shifted.subarray(1, 1 + bytes.length));
  expect(BloomFilter.deserialize(publicFilter.serialize()).has(fp)).toBe(false);
});

it("protects validated input bytes when adding to a deserialized public filter", () => {
  const bytes = Uint8Array.from(Buffer.from(fixtureBloom, "hex"));
  const saved = bytes.slice();
  const f = BloomFilter.deserialize(bytes);
  f.add("another.test");
  expect(f.getStats().count).toBe(2);
  expect(bytes).toEqual(saved);
  expect(f.has("another.test")).toBe(true);
  expect(BloomFilter.deserialize(f.serialize()).has("another.test")).toBe(true);
});

it("limits the number of unique canonical domains while reading an input stream", () => {
  const names = ["A.test.", "a.test", "b.test"];
  expect(() => buildFilter(names, { maxDomains: 1 })).toThrow(/maxDomains/);
  expect(deserializeArtifact(buildFilter(names, { maxDomains: 2 })).metadata.count).toBe(2);
  expect(() => buildFilter(names, { maxDomains: NaN })).toThrow(/maxDomains/);
});

it("rejects unrepresentable dimensions and invalid build rates even for exact artifacts", () => {
  for (const rate of [NaN, -1, 0, 1, 2, Infinity]) {
    expect(() => new BloomFilter(10, rate)).toThrow();
    expect(() => buildFilter(["a.test"], { falsePositiveRate: rate })).toThrow();
  }
  expect(() => new BloomFilter(10, 1e-150)).toThrow();
  expect(() => new BloomFilter(0)).toThrow();
  expect(() => new BloomFilter(1.5)).toThrow();
  expect(() => new BloomFilter(Number.MAX_SAFE_INTEGER)).toThrow();
});

it("rejects truncated, incompatible, oversized and corrupted input", () => {
  const original = Buffer.from(fixtureBloom, "hex");
  for (const offset of [
    0,
    4,
    5,
    6,
    7,
    8,
    12,
    16,
    17,
    18,
    20,
    24,
    28,
    36,
    44,
    original.length - 5,
    original.length - 1,
  ]) {
    const corrupt = Buffer.from(original);
    corrupt[offset] ^= 0xff;
    expect(() => deserializeArtifact(corrupt)).toThrow();
  }
  expect(() => deserializeArtifact(original.subarray(0, -1))).toThrow();
  expect(() => deserializeArtifact(original, { maxBytes: original.length - 1 })).toThrow();
  expect(() => deserializeArtifact(original, { maxDomains: 0 })).toThrow();
});

it("validates reserved and padding bytes, unused bits and canonical names even with a valid CRC", () => {
  for (const [fixture, offset, value, error] of [
    [fixtureBloom, 17, 1, "reserved byte"],
    [fixtureExact, 17, 1, "reserved byte"],
    [fixtureBloom, 55, 1, "padding"],
    [fixtureBloom, 59, 0x80, "unused bits"],
    [fixtureExact, 56, 65, "noncanonical"],
  ] as const) {
    const input = Buffer.from(fixture, "hex");
    input[offset] = value;
    input.writeUInt32LE(crc32(input.subarray(0, -4)), input.length - 4);
    expect(() => deserializeArtifact(input)).toThrow(error);
  }
});

it("matches all 500k members and the reference FPR on 5M structured negatives", () => {
  let state = 123456789;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  function domain() {
    let label = "";
    for (let i = 0; i < 8; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      label += alphabet[(state >>> 0) % 36];
    }
    return `${label}.com`;
  }
  const members = new Set<string>();
  while (members.size < 500_000) members.add(domain());
  const rates = [1e-9, 1e-4, 1e-3];
  const built = performance.now();
  const blobs = rates.map((falsePositiveRate) => buildFilter(members, { falsePositiveRate }));
  const ready = performance.now();
  const filters = blobs.map((blob) => deserializeArtifact(blob));
  const loaded = performance.now();
  console.info(
    `500k × 3 artifacts: build ${Math.round(ready - built)}ms, deserialize ${Math.round(loaded - ready)}ms`,
  );
  expect(filters[0].metadata).toMatchObject({ m: 21566382, k: 30, count: 500_000 });
  expect(readArtifact(blobs[0]).kind).toBe("bloom");
  for (const f of filters) {
    for (const d of members) if (!f.has(d)) throw new Error(`Member lost: ${d}`);
  }
  const hits = [0, 0, 0];
  for (let checked = 0; checked < 5_000_000; ) {
    const d = domain();
    if (members.has(d)) continue;
    checked++;
    for (let i = 0; i < filters.length; i++) if (filters[i].has(d)) hits[i]++;
  }
  expect(hits).toEqual([0, 498, 4911]);
}, 120_000);
