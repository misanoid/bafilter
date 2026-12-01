import { artifactLine, deserializeArtifact } from "../artifact.js";
import { standardSnapshot } from "../data/standard-snapshot.js";
import {
  type CacheAdapter,
  type CacheOptions,
  type SecondaryStorage,
  digestBytes,
  digestText,
  fromBase64,
  minChunkBytes,
  readCache,
  writeCache,
} from "./cache.js";
import {
  type Loaded,
  type LoadOptions,
  type Source,
  type Validation,
  acceptBytes,
  checkStaticDomains,
  loadSource,
  sourceName,
  validateLoaded,
} from "./loader.js";
import { LruMap } from "./lru.js";
import { presetBaseUrls } from "./presets.js";

export type { CacheAdapter, CacheOptions, SecondaryStorage, Source, Validation };

export interface SlotStats {
  source: string;
  available: boolean;
  count?: number;
  kind?: "exact" | "bloom";
  k?: number;
  m?: number;
  targetFpr?: number;
  estimatedFpr?: number;
  builtAt?: number;
  loadedFrom?: "snapshot" | "cache" | "source";
  version?: string;
  revision?: number;
  lastRefreshAt?: number;
  lastError?: string;
}

export interface StoreOptions {
  sources?: Source | Source[];
  validation?: Partial<Validation>;
  falsePositiveRate?: number;
  runtimeBuildMaxDomains?: number;
  loadTimeoutMs?: number;
  refresh?: {
    intervalMs?: number;
    mode?: "background" | "blocking" | "manual";
  };
  cache?: CacheOptions;
  waitUntil?: (promise: Promise<unknown>) => void;
  onError?: (event: { source: string; error: Error }) => void;
  onRefresh?: (event: SlotStats) => void;
  presetBaseUrls?: readonly string[];
  fetch?: typeof fetch;
}

interface Backoff {
  failures: number;
  retryAt: number;
}

interface State {
  accepted?: Loaded;
  loadedFrom?: SlotStats["loadedFrom"];
  lastRefreshAt?: number;
  lastError?: string;
  snapshotRejected?: boolean;
  sourceBackoff: Backoff;
  cacheBackoff: Backoff;
  cacheCheckedAt?: number;
  attempt: number;
  // Source loads are ordered by when they start, which a cache read can delay within an attempt.
  // Cache entries are ordered by revision and fetchedAt instead.
  loads: number;
  installedLoad: number;
  flights: Map<string, Promise<void>>;
  // Used where flights cannot be shared. It expires because a killed request never clears it.
  loading?: { attempt: number; until: number };
}

interface Slot {
  source: Source;
  name: string;
  options: LoadOptions;
  key?: string;
  state?: State;
}

function freshState(): State {
  return {
    sourceBackoff: { failures: 0, retryAt: 0 },
    cacheBackoff: { failures: 0, retryAt: 0 },
    attempt: 0,
    loads: 0,
    installedLoad: 0,
    flights: new Map(),
  };
}

// Keyed only by the slot key. Edge apps recreate fetch and storage objects for every request, so
// object identity would discard the state each time. cache.keyPrefix separates tenants.
// Slots hold their State directly, so an eviction only stops sharing it with new stores.
const states = new LruMap<State>(256);
const emptySlotPollMs = 60000;
const maxBackoffMs = 3600000;
let warnedEdge = false;

// Only resolved values are memoized: workerd requests must not await each other's promises.
const listDigests = new WeakMap<readonly string[], string>();
async function listDigest(domains: readonly string[]) {
  const known = listDigests.get(domains);
  if (known) return known;
  const digest = await digestText(JSON.stringify(domains));
  listDigests.set(domains, digest);
  return digest;
}

let snapshot: Loaded | undefined;
async function bundledSnapshot() {
  if (snapshot) return snapshot;
  const bytes = fromBase64(standardSnapshot);
  const digest = await digestBytes(bytes);
  if (!snapshot) {
    const filter = deserializeArtifact(bytes);
    snapshot = { bytes, digest, filter, fetchedAt: filter.metadata.builtAt };
  }
  return snapshot;
}

function integer(value: number, min: number, name: string) {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`Invalid ${name}`);
  return value;
}

function getValidation(overrides: Partial<Validation> | undefined, preset: boolean): Validation {
  const v: Validation = {
    timeoutMs: overrides?.timeoutMs ?? 10000,
    maxBytes: overrides?.maxBytes ?? 32 * 1024 * 1024,
    maxDomains: overrides?.maxDomains ?? 1_000_000,
    minDomains: overrides?.minDomains ?? (preset ? 1000 : 1),
    maxShrinkRatio: overrides?.maxShrinkRatio ?? 0.5,
    maxInvalidRatio: overrides?.maxInvalidRatio ?? 0.01,
    maxFalsePositiveRate: overrides?.maxFalsePositiveRate ?? 0.01,
  };
  for (const key of ["timeoutMs", "maxBytes", "minDomains", "maxDomains"] as const)
    integer(v[key], 1, key);
  if (v.maxDomains < v.minDomains) throw new RangeError("minDomains exceeds maxDomains");
  for (const key of ["maxShrinkRatio", "maxInvalidRatio"] as const) {
    if (!(v[key] >= 0 && v[key] <= 1)) throw new RangeError(`Invalid ${key}`);
  }
  if (!(v.maxFalsePositiveRate > 0 && v.maxFalsePositiveRate < 1))
    throw new RangeError("Invalid maxFalsePositiveRate");
  return v;
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}

// Concurrent attempts that saw the same failure count add one step together, not one each, and a
// late failure never shortens the wait that newer attempts have set.
function backOff(backoff: Backoff, seenFailures: number, maxMs = maxBackoffMs) {
  if (backoff.failures > seenFailures) return;
  backoff.retryAt = Date.now() + Math.min(maxMs, 1000 * 2 ** Math.min(12, backoff.failures));
  backoff.failures++;
}

function report(action: () => unknown) {
  // Observer failures must not replace an accepted filter or a source error.
  try {
    Promise.resolve(action()).catch(() => {});
  } catch {}
}

function stats(slot: Slot): SlotStats {
  const state = slot.state;
  const accepted = state?.accepted;
  return {
    ...accepted?.filter.metadata,
    source: slot.name,
    available: !!accepted,
    version: accepted?.digest,
    revision: accepted?.revision,
    loadedFrom: state?.loadedFrom,
    lastRefreshAt: state?.lastRefreshAt,
    lastError: state?.lastError,
  };
}

function install(
  state: State,
  data: Loaded,
  from: SlotStats["loadedFrom"],
  limits: Validation,
  load?: { order: number; startedAt: number; before?: Loaded },
) {
  const current = state.accepted;
  if (
    state.loadedFrom === "snapshot" &&
    current &&
    data.filter.metadata.builtAt < current.filter.metadata.builtAt
  ) {
    throw new Error("Artifact is older than the bundled snapshot");
  }
  if (current?.revision !== undefined) {
    if (data.revision === undefined || data.revision < current.revision) return false;
    if (data.revision === current.revision && data.digest !== current.digest)
      throw new Error("Conflicting revision");
  }
  if (current && data.revision === current.revision) {
    if (from === "cache" && data.fetchedAt <= current.fetchedAt) return false;
    if (load) {
      if (load.order < state.installedLoad) return false;
      // An entry installed during this load was published by another isolate after it had started.
      // An entry from before this load can only look newer if the clock was set back.
      if (current !== load.before && state.loadedFrom === "cache" && current.fetchedAt > load.startedAt)
        return false;
    }
  }
  if (
    current &&
    data.filter.metadata.count < current.filter.metadata.count * (1 - limits.maxShrinkRatio)
  ) {
    throw new Error("Source shrank beyond maxShrinkRatio");
  }
  state.accepted = data;
  state.loadedFrom = from;
  if (load) state.installedLoad = load.order;
  return true;
}

async function withDeadline<T>(
  ms: number,
  message: string,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([action(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function isWorkerd() {
  return globalThis.navigator?.userAgent === "Cloudflare-Workers" || "WebSocketPair" in globalThis;
}

function isLocal(source: Source): source is Extract<Source, { type: "domains" }> {
  return typeof source === "object" && source.type === "domains";
}

export function createFilterStore(options: StoreOptions = {}) {
  const fpr = options.falsePositiveRate ?? 1e-9;
  if (!(fpr > 0 && fpr < 1)) throw new RangeError("Invalid falsePositiveRate");
  const runtimeLimit = integer(options.runtimeBuildMaxDomains ?? 150000, 1, "runtimeBuildMaxDomains");
  const budget = integer(options.loadTimeoutMs ?? 3000, 1, "loadTimeoutMs");
  const interval = integer(options.refresh?.intervalMs ?? 86400000, 0, "intervalMs");
  const encoding = options.cache?.encoding ?? "base64";
  if (encoding !== "base64" && encoding !== "binary")
    throw new TypeError('cache.encoding must be "base64" or "binary"');
  // Without an adapter the only possible cache is secondary storage, which accepts only strings.
  const cacheOptions: CacheOptions = {
    ...options.cache,
    encoding: options.cache?.adapter ? encoding : "base64",
  };
  integer(cacheOptions.ttlSeconds ?? 604800, 1, "ttlSeconds");
  integer(cacheOptions.chunkBytes ?? 512 * 1024, minChunkBytes, "chunkBytes");
  let adapter = cacheOptions.adapter;
  const sources =
    options.sources === undefined
      ? ["standard" as const]
      : Array.isArray(options.sources)
        ? options.sources
        : [options.sources];
  const slots: Slot[] = sources.map((source) => {
    if (typeof source === "string" && source !== "standard" && source !== "strict")
      throw new Error("Unknown preset");
    if (typeof source === "object" && source.type === "loader" && !source.key)
      throw new Error("Loader key is required");
    const validation = getValidation(options.validation, typeof source === "string");
    if (fpr > validation.maxFalsePositiveRate)
      throw new RangeError(
        `falsePositiveRate (${fpr}) exceeds validation.maxFalsePositiveRate (${validation.maxFalsePositiveRate})`,
      );
    const loadOptions: LoadOptions = {
      validation,
      fetch: options.fetch ?? ((...args) => globalThis.fetch(...args)),
      falsePositiveRate: fpr,
      runtimeBuildMaxDomains: runtimeLimit,
      presetBaseUrls: options.presetBaseUrls ?? presetBaseUrls,
    };
    if (isLocal(source)) checkStaticDomains(source.domains, loadOptions);
    return { source, name: sourceName(source), options: loadOptions };
  });

  async function attach(slot: Slot): Promise<State> {
    if (slot.state) return slot.state;
    if (!slot.key) {
      const source = slot.source;
      let sourceId: readonly unknown[];
      if (typeof source === "string") sourceId = [source, slot.options.presetBaseUrls];
      else if (source.type === "loader") sourceId = ["loader", source.key];
      else if (source.type === "domains") sourceId = ["domains", await listDigest(source.domains)];
      else sourceId = [source.type, Array.isArray(source.url) ? source.url : [source.url]];
      const built = typeof source !== "string" && source.type !== "filter";
      const id = [
        artifactLine,
        sourceId,
        slot.options.validation,
        ...(built ? [fpr, runtimeLimit] : []),
      ];
      slot.key = `${cacheOptions.keyPrefix ?? "bafilter"}:${await digestText(JSON.stringify(id))}`;
    }
    slot.state ??= states.getOrCreate(slot.key, freshState);
    return slot.state;
  }

  function reportError(slot: Slot, error: unknown) {
    report(() => options.onError?.({ source: slot.name, error: asError(error) }));
  }

  // Request-scoped implementations can throw outside their request. That must not fail the lookup.
  function defer(work: Promise<unknown>) {
    const failed = (error: unknown) =>
      report(() => options.onError?.({ source: "waitUntil", error: asError(error) }));
    try {
      // An async callback rejects instead of throwing.
      Promise.resolve(options.waitUntil?.(work) as unknown).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  async function seed(slot: Slot, state: State) {
    if (slot.source !== "standard" || state.accepted || state.snapshotRejected) return;
    try {
      const seeded = await bundledSnapshot();
      if (state.accepted || state.snapshotRejected) return;
      validateLoaded(seeded, slot.options.validation);
      install(state, seeded, "snapshot", slot.options.validation);
    } catch (error) {
      // A stricter acceptance policy can still be satisfied by a newer upstream artifact.
      state.snapshotRejected = true;
      reportError(slot, error);
    }
  }

  // "strict" is a superset of "standard", so a snapshot match counts as a strict match, but a miss
  // proves nothing. The snapshot stays out of the slot's state so it cannot affect acceptance checks.
  async function strictFallback(slot: Slot) {
    if (slot.source !== "strict" || slot.state?.accepted) return;
    try {
      const fallback = await bundledSnapshot();
      validateLoaded(fallback, slot.options.validation);
      return fallback;
    } catch {
      // The store's own limits reject the snapshot, so the slot stays unavailable.
    }
  }

  function run(slot: Slot, state: State, mode: "refresh" | "auto" | "cache"): Promise<void> {
    // Secondary storage is bound after init and can be rebound. Use one binding for this attempt.
    const storage = adapter;
    const shared = !isWorkerd();
    // Stores that share this state can differ in storage. A flight without storage writes nothing,
    // so a store that has storage must not join it.
    const flightKey = (name: string) => (storage ? `${name}+cache` : name);
    const running = shared
      ? (state.flights.get(flightKey("refresh")) ?? state.flights.get(flightKey(mode)))
      : undefined;
    if (running) return running;
    const key = slot.key;
    if (key === undefined) throw new Error("Filter slot was not attached");
    const attempt = ++state.attempt;
    const { validation } = slot.options;
    const sourceFailures = state.sourceBackoff.failures;
    const cacheFailures = state.cacheBackoff.failures;
    // A hanging cache gets half of the time. If a source load can follow, the read then stops to leave
    // it the rest. Otherwise the cache backs off, but the read can still finish, or a slow cache would
    // never load. Explicit refreshes are not bound by the lookup budget.
    const cacheMs =
      (mode === "refresh" ? validation.timeoutMs : Math.min(budget, validation.timeoutMs)) / 2;
    let phase: "cache" | "source" | "write" = "cache";
    let slowReadReported = false;
    let order = 0;
    if (!shared) state.loading = { attempt, until: Date.now() + validation.timeoutMs };

    // With no filter, recovery matters more than sparing a failing cache.
    const cacheFailed = () =>
      backOff(state.cacheBackoff, cacheFailures, state.accepted ? maxBackoffMs : emptySlotPollMs);

    async function readStored(storage: CacheAdapter, key: string, signal: AbortSignal) {
      const message = "Cache read timed out";
      if (mode !== "cache")
        return withDeadline(cacheMs, message, (cacheSignal) =>
          readCache(storage, key, validation.maxBytes, cacheSignal),
        );
      const slow = setTimeout(() => {
        // Later lookups start a new read after the backoff instead of waiting for this one.
        if (state.flights.get(flightKey(mode)) === promise) state.flights.delete(flightKey(mode));
        slowReadReported = true;
        cacheFailed();
        reportError(slot, new Error(message));
      }, cacheMs);
      try {
        return await readCache(storage, key, validation.maxBytes, signal);
      } finally {
        clearTimeout(slow);
      }
    }

    const promise = withDeadline(validation.timeoutMs, "Filter load timed out", async (signal) => {
      if (storage && (mode === "refresh" || state.cacheBackoff.retryAt <= Date.now())) {
        try {
          const cached = await readStored(storage, key, signal);
          signal.throwIfAborted();
          if (
            cached &&
            (!state.accepted ||
              cached.fetchedAt > state.accepted.fetchedAt ||
              (cached.revision ?? 0) > (state.accepted.revision ?? 0))
          ) {
            const data = acceptBytes(cached, validation, state.accepted);
            if (
              typeof slot.source !== "string" ||
              (data.filter.metadata.source === slot.source && data.revision !== undefined)
            ) {
              install(state, data, "cache", validation);
            }
          }
          state.cacheCheckedAt = Date.now();
          state.cacheBackoff = { failures: 0, retryAt: 0 };
        } catch (error) {
          cacheFailed();
          signal.throwIfAborted();
          reportError(slot, error);
        }
      }
      if (mode === "cache") return;
      if (
        state.accepted &&
        (isLocal(slot.source) ||
          (mode !== "refresh" && Date.now() - state.accepted.fetchedAt < interval))
      )
        return;
      phase = "source";
      order = ++state.loads;
      const before = state.accepted;
      const startedAt = Date.now();
      let data = await loadSource(slot.source, slot.options, signal, before);
      signal.throwIfAborted();
      if (install(state, data, "source", validation, { order, startedAt, before })) {
        state.lastRefreshAt = Date.now();
        state.lastError = undefined;
        state.sourceBackoff = { failures: 0, retryAt: 0 };
        report(() => options.onRefresh?.(stats(slot)));
      } else {
        // Newer data won the race. An explicit refresh must still leave it in its own storage, unless
        // that storage already has something newer. A failed check must not prevent the write.
        if (mode !== "refresh" || !storage || !state.accepted) return;
        phase = "write";
        const stored = await withDeadline(cacheMs / 4, "Cache read timed out", (cacheSignal) =>
          readCache(storage, key, validation.maxBytes, cacheSignal),
        ).catch(() => undefined);
        signal.throwIfAborted();
        data = state.accepted;
        if (
          stored &&
          ((stored.revision ?? 0) > (data.revision ?? 0) ||
            (stored.revision === data.revision && stored.fetchedAt > data.fetchedAt))
        )
          return;
      }
      phase = "write";
      if (storage) {
        try {
          // A slow write can finish after a newer one. Repeat it until the accepted data is stored.
          for (let next: Loaded | undefined = data; next; ) {
            data = next;
            await writeCache(
              storage,
              key,
              {
                bytes: data.bytes,
                digest: data.digest,
                fetchedAt: data.fetchedAt,
                etag: data.etag,
                url: data.url,
                revision: data.revision,
              },
              cacheOptions,
              validation.timeoutMs,
              signal,
            );
            next = state.accepted === data ? undefined : state.accepted;
          }
        } catch (error) {
          // Explicit refresh is also used by cron writers: surface failed persistence.
          if (mode === "refresh" || signal.aborted) throw error;
          reportError(slot, error);
        }
      }
    })
      .catch((error) => {
        // Only a failed source load delays the next one. Cache trouble has its own backoff.
        if (phase === "source") {
          if (order < state.installedLoad) throw error;
          state.lastRefreshAt = Date.now();
          backOff(state.sourceBackoff, sourceFailures);
        }
        if (phase === "source" || mode === "refresh") state.lastError = asError(error).message;
        if (!slowReadReported) reportError(slot, error);
        throw asError(error);
      })
      .finally(() => {
        if (state.flights.get(flightKey(mode)) === promise) state.flights.delete(flightKey(mode));
        if (state.loading?.attempt === attempt) state.loading = undefined;
      });
    if (shared) state.flights.set(flightKey(mode), promise);
    return promise;
  }

  async function prepare(slot: Slot, force: boolean) {
    const state = await attach(slot);
    await seed(slot, state);
    if (force) return run(slot, state, "refresh");
    const mode = options.refresh?.mode ?? "background";
    const local = isLocal(slot.source);
    if (state.accepted && local) return;
    const now = Date.now();
    const loadDue =
      (local || mode !== "manual") &&
      state.sourceBackoff.retryAt <= now &&
      (!state.accepted || now - state.accepted.fetchedAt >= interval);
    // An empty slot checks more often, so it soon picks up a writer's first publication.
    const pollMs = state.accepted ? interval : Math.min(interval, emptySlotPollMs);
    const cacheDue =
      adapter &&
      state.cacheBackoff.retryAt <= now &&
      (state.cacheCheckedAt === undefined || now - state.cacheCheckedAt >= pollMs);
    if (!loadDue && !cacheDue) return;
    // Another request is already loading. Its promise cannot be awaited in workerd, so serve the
    // accepted filter instead of starting the same load again.
    if (state.accepted && mode !== "blocking" && state.loading && state.loading.until > now) return;
    const promise = run(slot, state, loadDue ? "auto" : "cache");
    if (!state.accepted || mode !== "background") return promise;
    if (!options.waitUntil && (isWorkerd() || "EdgeRuntime" in globalThis)) {
      if (!warnedEdge) {
        warnedEdge = true;
        console.warn("bafilter: edge refresh waits for loading when waitUntil is unavailable");
      }
      return promise;
    }
    const background = promise.catch(() => {});
    defer(background);
  }

  async function warmup() {
    // The request budget is independent from the longer source-validation budget.
    const work = Promise.allSettled(slots.map((slot) => prepare(slot, false)));
    try {
      await withDeadline(budget, "Filter load timed out", () => work);
    } catch {
      // A cold edge request can finish before its source I/O; let this attempt populate the isolate.
      defer(work);
    }
  }

  return {
    async lookup(candidates: readonly string[]) {
      await warmup();
      let unavailable = false;
      for (const slot of slots) {
        const fallback = await strictFallback(slot);
        const accepted = slot.state?.accepted;
        if (!accepted) unavailable = true;
        const active = accepted ?? fallback;
        const matchedDomain = active && candidates.find((name) => active.filter.has(name));
        if (matchedDomain !== undefined)
          return {
            matchedDomain,
            source: accepted ? slot.name : "standard",
            filterVersion: active?.digest,
            unavailable: false,
          };
      }
      return {
        unavailable,
        matchedDomain: undefined,
        source: undefined,
        filterVersion: undefined,
      };
    },
    warmup,
    async refresh() {
      const results = await Promise.allSettled(slots.map((slot) => prepare(slot, true)));
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Filter refresh failed");
    },
    getStats: () => slots.map(stats),
    bindSecondaryStorage(storage: SecondaryStorage) {
      // The state keeps its timestamps: Better Auth can be recreated with new storage per request.
      if (cacheOptions.useSecondaryStorage && !cacheOptions.adapter) adapter = storage;
    },
  };
}
