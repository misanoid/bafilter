import { positions } from "./bloom/hash.js";
import { normalizeDomain } from "./core/domain.js";

// Format and normalizer versions. Nothing else decides whether an artifact can be read.
export const artifactLine = "v1-n1";
export const EXACT_LIMIT = 1024;
const HEADER_SIZE = 48;
const MAGIC = 0x46454142; // "BAEF" in little-endian.
const isLittleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ArtifactLimits {
  maxBytes?: number;
  minDomains?: number;
  maxDomains?: number;
}

interface Common {
  count: number;
  source: string;
  builtAt: number;
}
export interface BloomData extends Common {
  kind: "bloom";
  m: number;
  k: number;
  targetFpr: number;
  words: Uint32Array;
  exceptions: Set<string>;
}
interface ExactData extends Common {
  kind: "exact";
  names: Set<string>;
}
type Data = BloomData | ExactData;
export interface ArtifactMetadata extends Common {
  kind: "bloom" | "exact";
  estimatedFpr: number;
  m?: number;
  k?: number;
  targetFpr?: number;
}
export interface Artifact {
  has(domain: string): boolean;
  metadata: ArtifactMetadata;
}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid BAEF artifact: ${message}`);
}
export function checkRate(rate: number) {
  if (!Number.isFinite(rate) || rate <= 0 || rate >= 1)
    throw new RangeError("falsePositiveRate must be between 0 and 1");
}
export function newBloom(capacity: number, p: number, source: string, builtAt: number): BloomData {
  checkRate(p);
  const m = Math.ceil((-capacity * Math.log(p)) / Math.LN2 ** 2);
  const k = Math.max(1, Math.round((m / capacity) * Math.LN2));
  requireValid(
    Number.isSafeInteger(capacity) &&
      capacity > 0 &&
      capacity <= 0xffffffff &&
      m > 0 &&
      m < 0x100000000 &&
      k <= 255,
    "unrepresentable Bloom dimensions",
  );
  return {
    kind: "bloom",
    count: 0,
    source,
    builtAt,
    m,
    k,
    targetFpr: p,
    words: new Uint32Array(Math.ceil(m / 32)),
    exceptions: new Set(),
  };
}
export function addBloom(data: BloomData, domain: string) {
  requireValid(data.count < 0xffffffff, "count overflow");
  positions(domain, data.m, data.k, (pos) => {
    const index = pos >>> 5;
    data.words[index] = (data.words[index] ?? 0) | (1 << (pos & 31));
    return true;
  });
  data.exceptions.delete(domain);
  data.count++;
}
export function hasBloom(data: BloomData, domain: string) {
  return (
    !data.exceptions.has(domain) &&
    positions(domain, data.m, data.k, (pos) => !!((data.words[pos >>> 5] ?? 0) & (1 << (pos & 31))))
  );
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 255] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// v1 fixed 48-byte header. Multi-byte fields are LE:
//   0 u32 magic          4 u8 format     5 u8 kind       6 u8 normalizer   7 u8 hash
//   8 u32 count         12 u32 m        16 u8 k         17 u8 reserved (0)
//  18 u16 source bytes  20 u32 names    24 u32 names bytes
//  28 f64 builtAt       36 f64 target FPR               44 u32 Bloom bytes
// Variable sections follow in order: UTF-8 source, sorted u8-length-prefixed ASCII names,
// zero padding to a multiple of 4 and the u32 words (Bloom only), CRC32 of everything before it.
export function encodeArtifact(data: Data) {
  const source = encode.encode(data.source);
  requireValid(
    source.length <= 65535 && Number.isSafeInteger(data.builtAt) && data.builtAt >= 0,
    "metadata",
  );
  const names = [...(data.kind === "bloom" ? data.exceptions : data.names)].sort();
  const namesBytes = names.reduce((sum, name) => sum + 1 + name.length, 0);
  const namesEnd = HEADER_SIZE + source.length + namesBytes;
  const bitsOffset = data.kind === "bloom" ? Math.ceil(namesEnd / 4) * 4 : namesEnd;
  const bitLength = data.kind === "bloom" ? data.words.byteLength : 0;
  const result = new Uint8Array(bitsOffset + bitLength + 4);
  const view = new DataView(result.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint8(4, 1); // Format.
  view.setUint8(5, data.kind === "bloom" ? 1 : 0);
  view.setUint8(6, 1); // Normalizer.
  view.setUint8(7, data.kind === "bloom" ? 1 : 0); // Hash.
  view.setUint32(8, data.count, true);
  view.setUint32(12, data.kind === "bloom" ? data.m : 0, true);
  view.setUint8(16, data.kind === "bloom" ? data.k : 0);
  view.setUint16(18, source.length, true);
  view.setUint32(20, names.length, true);
  view.setUint32(24, namesBytes, true);
  view.setFloat64(28, data.builtAt, true);
  view.setFloat64(36, data.kind === "bloom" ? data.targetFpr : 0, true);
  view.setUint32(44, bitLength, true);
  let offset = HEADER_SIZE;
  result.set(source, offset);
  offset += source.length;
  for (const name of names) {
    result[offset++] = name.length;
    for (let i = 0; i < name.length; i++) result[offset++] = name.charCodeAt(i);
  }
  if (data.kind === "bloom") {
    if (isLittleEndian) new Uint32Array(result.buffer, bitsOffset, data.words.length).set(data.words);
    else
      data.words.forEach((word, i) => {
        view.setUint32(bitsOffset + i * 4, word, true);
      });
  }
  view.setUint32(result.length - 4, crc32(result.subarray(0, -4)), true);
  return result;
}

export function readArtifact(bytes: Uint8Array, limits: ArtifactLimits = {}): Data {
  requireValid(
    bytes.byteLength >= HEADER_SIZE + 4 && bytes.byteLength <= (limits.maxBytes ?? 32 * 1024 * 1024),
    "byte length",
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireValid(
    view.getUint32(0, true) === MAGIC && bytes[4] === 1 && bytes[6] === 1,
    "magic, format or normalizer",
  );
  const isBloom = bytes[5] === 1;
  requireValid((isBloom || bytes[5] === 0) && bytes[7] === (isBloom ? 1 : 0), "kind or hash scheme");
  requireValid(bytes[17] === 0, "reserved byte");
  const count = view.getUint32(8, true),
    m = view.getUint32(12, true),
    k = view.getUint8(16);
  requireValid(
    count >= (limits.minDomains ?? 1) && count <= (limits.maxDomains ?? 1_000_000),
    "domain count",
  );
  const namesStart = HEADER_SIZE + view.getUint16(18, true);
  const nameCount = view.getUint32(20, true);
  requireValid(nameCount <= (limits.maxDomains ?? 1_000_000), "name count");
  const namesEnd = namesStart + view.getUint32(24, true);
  const builtAt = view.getFloat64(28, true),
    targetFpr = view.getFloat64(36, true);
  const bitsLength = view.getUint32(44, true);
  const bitsOffset = isBloom ? Math.ceil(namesEnd / 4) * 4 : namesEnd;
  requireValid(
    bitsOffset + bitsLength + 4 === bytes.length && nameCount <= (namesEnd - namesStart) / 2,
    "section boundaries",
  );
  requireValid(Number.isSafeInteger(builtAt) && builtAt >= 0, "timestamp");
  if (isBloom) {
    requireValid(
      m > 0 && k > 0 && targetFpr > 0 && targetFpr < 1 && bitsLength === 4 * Math.ceil(m / 32),
      "Bloom dimensions",
    );
  } else {
    requireValid(
      m === 0 &&
        k === 0 &&
        targetFpr === 0 &&
        bitsLength === 0 &&
        nameCount === count &&
        count <= EXACT_LIMIT,
      "exact dimensions",
    );
  }
  requireValid(
    bytes.subarray(namesEnd, bitsOffset).every((byte) => byte === 0),
    "padding",
  );
  requireValid(crc32(bytes.subarray(0, -4)) === view.getUint32(bytes.length - 4, true), "CRC32");
  const source = decode.decode(bytes.subarray(HEADER_SIZE, namesStart));
  let pos = namesStart;
  let previous = "";
  const names = new Set<string>();
  for (let i = 0; i < nameCount; i++) {
    const length = bytes[pos++];
    requireValid(length && pos + length <= namesEnd, "name length");
    const name = decode.decode(bytes.subarray(pos, pos + length));
    requireValid(
      name > previous && normalizeDomain(name) === name,
      "noncanonical, duplicate or unsorted name",
    );
    names.add(name);
    previous = name;
    pos += length;
  }
  requireValid(pos === namesEnd, "trailing name bytes");
  if (!isBloom) return { kind: "exact", count, builtAt, source, names };
  const remainder = m % 32;
  requireValid(
    !remainder || view.getUint32(bitsOffset + bitsLength - 4, true) >>> remainder === 0,
    "unused bits",
  );
  const offset = bytes.byteOffset + bitsOffset;
  const words =
    isLittleEndian && offset % 4 === 0
      ? new Uint32Array(bytes.buffer, offset, bitsLength / 4)
      : Uint32Array.from({ length: bitsLength / 4 }, (_, i) =>
          view.getUint32(bitsOffset + 4 * i, true),
        );
  return { kind: "bloom", count, builtAt, source, m, k, targetFpr, words, exceptions: names };
}

export function metadata(data: Data): ArtifactMetadata {
  const { kind, count, source, builtAt } = data;
  if (data.kind === "exact") return { kind, count, source, builtAt, estimatedFpr: 0 };
  let filled = 0;
  for (let x of data.words) {
    x -= (x >>> 1) & 0x55555555;
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    filled += (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }
  const { m, k, targetFpr } = data;
  return { kind, count, source, builtAt, m, k, targetFpr, estimatedFpr: (filled / m) ** k };
}
export function deserializeArtifact(bytes: Uint8Array, limits?: ArtifactLimits): Artifact {
  const data = readArtifact(bytes, limits);
  return {
    metadata: metadata(data),
    has:
      data.kind === "exact" ? (domain) => data.names.has(domain) : (domain) => hasBloom(data, domain),
  };
}
