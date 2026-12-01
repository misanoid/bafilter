import { artifactLine, deserializeArtifact } from "../artifact.js";
import { buildNormalizedFilterInBatches } from "./build-filter.js";
import { type AcceptedBytes, digestBytes, isDigest } from "./cache.js";
import { normalizeDomain } from "./normalize.js";
import type { Preset } from "./presets.js";

export type Source =
  | Preset
  | { type: "filter" | "list"; url: string | string[] }
  | { type: "domains"; domains: string[] }
  | { type: "loader"; key: string; load: () => Promise<string[] | Uint8Array> };

export interface Validation {
  timeoutMs: number;
  maxBytes: number;
  maxDomains: number;
  minDomains: number;
  maxShrinkRatio: number;
  maxInvalidRatio: number;
  /** Highest estimated false-positive rate accepted from a Bloom artifact. */
  maxFalsePositiveRate: number;
}

export interface LoadOptions {
  validation: Validation;
  runtimeBuildMaxDomains: number;
  falsePositiveRate: number;
  presetBaseUrls: readonly string[];
  fetch: typeof fetch;
}

export type Loaded = AcceptedBytes & {
  filter: ReturnType<typeof deserializeArtifact>;
};

export function acceptBytes(data: AcceptedBytes, validation: Validation, previous?: Loaded): Loaded {
  const loaded = { ...data, filter: deserializeArtifact(data.bytes, validation) };
  validateLoaded(loaded, validation, previous);
  return loaded;
}

/** Checks a decoded artifact against one store's limits. */
export function validateLoaded(data: Loaded, validation: Validation, previous?: Loaded) {
  const { count, estimatedFpr, targetFpr } = data.filter.metadata;
  if (data.bytes.length > validation.maxBytes) throw new Error("Source exceeds maxBytes");
  validateCount(count, validation, previous?.filter.metadata.count);
  // A saturated filter matches every domain, so it would block every signup.
  if (
    estimatedFpr > validation.maxFalsePositiveRate ||
    (targetFpr !== undefined && estimatedFpr > 10 * targetFpr)
  ) {
    throw new Error(
      `Estimated false-positive rate ${estimatedFpr} exceeds maxFalsePositiveRate or 10x the target rate`,
    );
  }
}

function validateCount(count: number, validation: Validation, previous?: number) {
  if (!Number.isSafeInteger(count) || count < validation.minDomains || count > validation.maxDomains) {
    throw new Error("Domain count exceeds configured limits");
  }
  if (previous && count < previous * (1 - validation.maxShrinkRatio)) {
    throw new Error("Source shrank beyond maxShrinkRatio");
  }
}

export function sourceName(source: Source): string {
  if (typeof source === "string") return source;
  if (source.type === "loader") return source.key;
  if (source.type === "domains") return "domains";
  return Array.isArray(source.url) ? (source.url[0] ?? "") : source.url;
}

async function readBody(response: Response, limit: number, signal: AbortSignal) {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.body) throw new Error("Response contains no data");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (Number(response.headers.get("content-length")) > limit)
      throw new Error("Source exceeds maxBytes");
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error("Source exceeds maxBytes");
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function* textLines(text: string) {
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    if (end === -1) {
      yield text.slice(start);
      return;
    }
    yield text.slice(start, end);
    start = end + 1;
  }
}

type ListLimits = Pick<LoadOptions, "validation" | "runtimeBuildMaxDomains">;

/** Collects list rows and enforces the limits shared by downloaded and static lists. */
class DomainList {
  readonly domains = new Set<string>();
  private encoder = new TextEncoder();
  private inputBytes = 0;
  private validLines = 0;
  private invalid = 0;
  private firstInvalid = "";

  constructor(
    private readonly limits: ListLimits,
    private readonly measureBytes: boolean,
  ) {}

  add(entry: unknown) {
    const { validation, runtimeBuildMaxDomains } = this.limits;
    if (typeof entry !== "string") throw new Error("Invalid list item: expected a string");
    if (this.measureBytes) {
      this.inputBytes += this.encoder.encode(entry).length + 1;
      if (this.inputBytes > validation.maxBytes) throw new Error("Source exceeds maxBytes");
    }
    const row = entry.trim();
    if (!row || row.startsWith("#") || row.startsWith("//")) return;
    const domain = normalizeDomain(row);
    if (!domain) {
      if (!this.invalid++) this.firstInvalid = row.slice(0, 100);
      return;
    }
    this.validLines++;
    this.domains.add(domain);
    if (this.domains.size > runtimeBuildMaxDomains)
      throw new Error("List exceeds runtimeBuildMaxDomains; build the artifact with the CLI");
    if (this.domains.size > validation.maxDomains) throw new Error("Source exceeds maxDomains");
  }

  finish(previousCount?: number) {
    const { validation } = this.limits;
    if (this.invalid > validation.maxInvalidRatio * (this.validLines + this.invalid))
      throw new Error(
        `List exceeds maxInvalidRatio; first invalid entry: ${JSON.stringify(this.firstInvalid)}`,
      );
    validateCount(this.domains.size, validation, previousCount);
    return this.domains;
  }
}

const checkedLists = new WeakMap<readonly unknown[], Set<string>>();

/** Throws for a static list that could never load. Each array is scanned once per set of limits. */
export function checkStaticDomains(entries: readonly unknown[], limits: ListLimits) {
  if (!Array.isArray(entries) || !entries.length)
    throw new TypeError("Invalid domains source: expected a non-empty array");
  const key = JSON.stringify([limits.validation, limits.runtimeBuildMaxDomains]);
  const passed = checkedLists.get(entries) ?? new Set();
  if (passed.has(key)) return;
  try {
    const list = new DomainList(limits, true);
    for (const entry of entries) list.add(entry);
    list.finish();
  } catch (error) {
    throw new TypeError(`Invalid domains source: ${error instanceof Error ? error.message : error}`);
  }
  checkedLists.set(entries, passed.add(key));
}

async function fromList(
  entries: Iterable<string>,
  options: LoadOptions,
  name: string,
  signal: AbortSignal,
  measureBytes: boolean,
  previous?: Loaded,
) {
  const list = new DomainList(options, measureBytes);
  let lines = 0;
  for (const entry of entries) {
    if (++lines % 20000 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    list.add(entry);
  }
  return buildNormalizedFilterInBatches(list.finish(previous?.filter.metadata.count), {
    maxDomains: options.validation.maxDomains,
    source: name,
    // The estimated rate lands slightly above or below the target, so build below the accepted
    // maximum. Otherwise a target equal to that maximum could never be accepted.
    falsePositiveRate: Math.min(options.falsePositiveRate, options.validation.maxFalsePositiveRate / 2),
  });
}

async function readConditional(
  url: string,
  options: LoadOptions,
  signal: AbortSignal,
  current?: Loaded,
) {
  const etag = current?.url === url ? current.etag : undefined;
  // Platform fetch throws "Illegal invocation" when called as a method of another object.
  const { fetch: request } = options;
  const response = await request(url, {
    signal,
    headers: etag ? { "If-None-Match": etag } : {},
  });
  if (response.status === 304 && (!current || !etag))
    throw new Error("Unexpected 304 without an accepted version");
  return response;
}

function parseEntry(text: string, preset: Preset, limits: Validation) {
  const entry = JSON.parse(text)?.[preset];
  if (
    !entry ||
    !isDigest(entry.sha256) ||
    !Number.isSafeInteger(entry.revision) ||
    entry.revision < 1 ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 1 ||
    entry.size > limits.maxBytes ||
    !Number.isSafeInteger(entry.builtAt) ||
    entry.builtAt < 0
  )
    throw new Error("Invalid preset manifest");
  validateCount(entry.count, limits);
  return entry as {
    revision: number;
    sha256: string;
    size: number;
    count: number;
    builtAt: number;
  };
}

async function fromPreset(
  preset: Preset,
  options: LoadOptions,
  signal: AbortSignal,
  current?: Loaded,
): Promise<Loaded> {
  let lastError: unknown = new Error("No preset mirrors");
  const { fetch: request, presetBaseUrls } = options;
  const roots = presetBaseUrls.map((base) => `${base.replace(/\/+$/, "")}/${artifactLine}`);
  for (const root of roots) {
    try {
      signal.throwIfAborted();
      const url = `${root}/manifest.json`;
      const response = await readConditional(url, options, signal, current);
      if (current && response.status === 304) return { ...current, fetchedAt: Date.now() };
      const manifest = await readBody(response, Math.min(options.validation.maxBytes, 65536), signal);
      const entry = parseEntry(new TextDecoder().decode(manifest), preset, options.validation);
      if (
        current &&
        current.revision === undefined &&
        entry.builtAt < current.filter.metadata.builtAt
      ) {
        throw new Error("Preset is older than the bundled snapshot");
      }
      if (current?.revision !== undefined) {
        if (entry.revision < current.revision) throw new Error("Preset revision is older than current");
        if (entry.revision === current.revision && current.digest !== entry.sha256)
          throw new Error("Conflicting preset revision");
      }
      let result = current;
      if (!result || entry.sha256 !== result.digest) {
        // A manifest and its immutable binary can be served by different mirrors.
        for (const mirror of new Set([root, ...roots])) {
          try {
            signal.throwIfAborted();
            const bin = await request(`${mirror}/${preset}/${entry.sha256}.bin`, { signal });
            const bytes = await readBody(bin, entry.size, signal);
            if (bytes.length !== entry.size || (await digestBytes(bytes)) !== entry.sha256)
              throw new Error("Artifact digest or size mismatch");
            result = acceptBytes(
              { bytes, digest: entry.sha256, fetchedAt: Date.now() },
              options.validation,
              current,
            );
            break;
          } catch (error) {
            lastError = error;
          }
        }
      }
      if (!result || result.digest !== entry.sha256) throw lastError;
      const meta = result.filter.metadata;
      if (
        meta.count !== entry.count ||
        meta.builtAt !== entry.builtAt ||
        meta.source !== preset ||
        result.bytes.length !== entry.size
      )
        throw new Error("Artifact metadata does not match manifest");
      return {
        ...result,
        fetchedAt: Date.now(),
        revision: entry.revision,
        etag: response.headers.get("etag") ?? undefined,
        url,
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function loadSource(
  source: Source,
  options: LoadOptions,
  signal: AbortSignal,
  current?: Loaded,
): Promise<Loaded> {
  if (typeof source === "string") return fromPreset(source, options, signal, current);
  const name = sourceName(source);
  if (source.type === "loader" || source.type === "domains") {
    const data = source.type === "loader" ? await source.load() : source.domains;
    signal.throwIfAborted();
    if (!(data instanceof Uint8Array) && !Array.isArray(data))
      throw new Error("Loader returned invalid data");
    if (data instanceof Uint8Array && data.length > options.validation.maxBytes)
      throw new Error("Source exceeds maxBytes");
    const bytes =
      data instanceof Uint8Array
        ? Uint8Array.from(data)
        : await fromList(data, options, name, signal, true, current);
    return acceptBytes(
      { bytes, digest: await digestBytes(bytes), fetchedAt: Date.now() },
      options.validation,
      current,
    );
  }
  const urls = Array.isArray(source.url) ? source.url : [source.url];
  let lastError: unknown = new Error("No source URLs");
  for (const url of urls) {
    try {
      signal.throwIfAborted();
      const response = await readConditional(url, options, signal, current);
      if (current && response.status === 304) return { ...current, fetchedAt: Date.now() };
      let bytes: Uint8Array = await readBody(response, options.validation.maxBytes, signal);
      if (source.type === "list") {
        bytes = await fromList(
          textLines(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
          options,
          name,
          signal,
          false,
          current,
        );
      }
      return acceptBytes(
        {
          bytes,
          digest: await digestBytes(bytes),
          fetchedAt: Date.now(),
          url,
          etag: response.headers.get("etag") ?? undefined,
        },
        options.validation,
        current,
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
