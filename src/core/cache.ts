/** `get` returns what `set` stored, or null/undefined when the key is missing. */
export interface CacheAdapter {
  get(key: string): Promise<unknown> | unknown;
  /** Values are strings unless `encoding` is "binary", which also stores Uint8Array values. */
  set(key: string, value: Uint8Array | string, ttlSeconds?: number): Promise<unknown> | unknown;
}

export interface SecondaryStorage {
  get(key: string): Promise<unknown> | unknown;
  set(key: string, value: string, ttlSeconds?: number): Promise<unknown> | unknown;
}

export interface CacheOptions {
  useSecondaryStorage?: boolean;
  adapter?: CacheAdapter;
  /** Separates tenants in memory as well as in storage, so it also applies without a cache. */
  keyPrefix?: string;
  ttlSeconds?: number;
  chunkBytes?: number;
  /** Encoding for adapter values. Default "base64". Secondary storage always uses base64. */
  encoding?: "base64" | "binary";
}

export interface AcceptedBytes {
  bytes: Uint8Array;
  digest: string;
  fetchedAt: number;
  revision?: number;
  url?: string;
  etag?: string;
}

// Some clients (such as @upstash/redis) run JSON.parse on every value they read and keep the raw
// string only when parsing fails. This prefix makes parsing always fail.
const textPrefix = "baf:";
export const minChunkBytes = textPrefix.length + 4;

export function fromBase64(encoded: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export async function digestBytes(bytes: Uint8Array): Promise<string> {
  const view =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(bytes);
  const result = await crypto.subtle.digest("SHA-256", view);
  return Array.from(new Uint8Array(result), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const digestText = (value: string) => digestBytes(new TextEncoder().encode(value));
export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

interface Pointer extends Omit<AcceptedBytes, "bytes"> {
  length: number;
  stride: number;
  parts: number;
  encoding: "base64" | "binary";
}

function partKey(key: string, pointer: Pointer, index: number) {
  return [key, pointer.digest, pointer.encoding, pointer.stride, index].join(":");
}

export async function writeCache(
  adapter: CacheAdapter,
  key: string,
  data: AcceptedBytes,
  options: CacheOptions,
  writeTimeoutMs = 10000,
  signal?: AbortSignal,
) {
  const limit = options.chunkBytes ?? 512 * 1024;
  const ttl = options.ttlSeconds ?? 7 * 86400;
  const encoding = options.encoding ?? "base64";
  const stride = encoding === "base64" ? Math.floor((limit - textPrefix.length) / 4) * 3 : limit;
  if (!Number.isSafeInteger(stride) || stride < 1) throw new Error("Invalid chunkBytes");
  const { bytes, ...info } = data;
  const pointer: Pointer = {
    ...info,
    length: bytes.length,
    stride,
    parts: Math.ceil(bytes.length / stride),
    encoding,
  };
  // Refresh the part TTL even when the same digest is republished.
  for (let i = 0; i < pointer.parts; i++) {
    signal?.throwIfAborted();
    const part = bytes.subarray(i * stride, (i + 1) * stride);
    await adapter.set(
      partKey(key, pointer, i),
      encoding === "base64" ? textPrefix + toBase64(part) : part,
      ttl + Math.ceil(writeTimeoutMs / 1000) + 1,
    );
  }
  signal?.throwIfAborted();
  await adapter.set(key, textPrefix + JSON.stringify(pointer), ttl);
}

function parsePointer(raw: unknown): Pointer {
  if (typeof raw !== "string")
    throw new Error(`Cache pointer has an unsupported type (${typeof raw}); expected a string`);
  if (!raw.startsWith(textPrefix) || raw.length > 16384) throw new Error("Malformed cache pointer");
  let pointer: Pointer | null;
  try {
    pointer = JSON.parse(raw.slice(textPrefix.length));
  } catch {
    throw new Error("Malformed cache pointer");
  }
  if (
    !pointer ||
    !isDigest(pointer.digest) ||
    !Number.isSafeInteger(pointer.fetchedAt) ||
    pointer.fetchedAt < 0 ||
    !Number.isSafeInteger(pointer.length) ||
    pointer.length < 1 ||
    !Number.isSafeInteger(pointer.stride) ||
    pointer.stride < 1 ||
    pointer.parts !== Math.ceil(pointer.length / pointer.stride) ||
    (pointer.encoding !== "binary" && pointer.encoding !== "base64") ||
    (pointer.revision !== undefined &&
      (!Number.isSafeInteger(pointer.revision) || pointer.revision < 1)) ||
    (pointer.url !== undefined && typeof pointer.url !== "string") ||
    (pointer.etag !== undefined && typeof pointer.etag !== "string")
  )
    throw new Error("Malformed cache pointer");
  return pointer;
}

function decodePart(raw: unknown, encoding: Pointer["encoding"], length: number) {
  if (encoding === "binary") {
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    return raw instanceof Uint8Array ? raw : undefined;
  }
  if (
    typeof raw !== "string" ||
    !raw.startsWith(textPrefix) ||
    raw.length !== textPrefix.length + Math.ceil(length / 3) * 4
  )
    return;
  try {
    return fromBase64(raw.slice(textPrefix.length));
  } catch {}
}

/** Resolves to undefined on a miss. A pointer that exists but cannot be read is an error. */
export async function readCache(
  adapter: CacheAdapter,
  key: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<AcceptedBytes | undefined> {
  const raw = await adapter.get(key);
  if (raw === null || raw === undefined) return;
  const pointer = parsePointer(raw);
  // Writer clocks can run slightly ahead, so a future timestamp is a miss rather than an error.
  if (pointer.length > maxBytes || pointer.fetchedAt > Date.now()) return;

  const bytes = new Uint8Array(pointer.length);
  for (let i = 0; i < pointer.parts; i++) {
    signal?.throwIfAborted();
    const expected = Math.min(pointer.stride, bytes.length - i * pointer.stride);
    const part = decodePart(await adapter.get(partKey(key, pointer, i)), pointer.encoding, expected);
    if (part?.length !== expected) return;
    bytes.set(part, i * pointer.stride);
  }
  if ((await digestBytes(bytes)) !== pointer.digest) return;
  return {
    bytes,
    digest: pointer.digest,
    fetchedAt: pointer.fetchedAt,
    url: pointer.url,
    etag: pointer.etag,
    revision: pointer.revision,
  };
}
