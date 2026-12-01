import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFilterStore, type StoreOptions } from "../src/core/store.js";

const hour = 3600000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(extra: StoreOptions = {}) {
  const values = new Map<string, unknown>();
  const work: Promise<unknown>[] = [];
  const get = vi.fn(async (key: string): Promise<unknown> => values.get(key));
  const set = vi.fn(async (key: string, value: unknown) => void values.set(key, value));
  const load = vi.fn(async () => ["bad.example"]);
  const onError = vi.fn();
  const store = createFilterStore({
    cache: { keyPrefix: crypto.randomUUID(), adapter: { get, set } },
    sources: { type: "loader", key: "cached", load },
    refresh: { intervalMs: hour },
    waitUntil: (promise) => work.push(promise),
    onError,
    ...extra,
  });
  return {
    get,
    set,
    load,
    onError,
    store,
    async lookup() {
      const result = await store.lookup(["bad.example"]);
      await Promise.all(work.splice(0));
      return result;
    },
  };
}

describe.each(["background", "manual"] as const)("cache outage in %s mode", (mode) => {
  it("backs off rejected reads while the filter is fresh, and recovers", async () => {
    const t = setup({ refresh: { mode, intervalMs: hour } });
    t.get.mockRejectedValue(new Error("cache down"));
    await t.store.refresh();
    expect(t.onError).toHaveBeenCalledTimes(1);
    expect(t.load).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) expect((await t.lookup()).matchedDomain).toBe("bad.example");
    expect(t.get).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1001);
    for (let i = 0; i < 5; i++) await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1001);
    for (let i = 0; i < 5; i++) await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.onError).toHaveBeenCalledTimes(2);
    expect(t.store.getStats()[0].lastError).toBeUndefined();

    // An explicit refresh reads the cache during backoff and adds one more step to it.
    await t.store.refresh();
    expect(t.get).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(3000);
    await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(3);

    t.get.mockResolvedValue(null);
    vi.advanceTimersByTime(1001);
    for (let i = 0; i < 5; i++) await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(4);

    // The successful read reset the counter, so the next outage starts again at one second.
    t.get.mockRejectedValue(new Error("cache down"));
    vi.advanceTimersByTime(hour);
    for (let i = 0; i < 5; i++) await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(1001);
    for (let i = 0; i < 5; i++) await t.lookup();
    expect(t.get).toHaveBeenCalledTimes(6);
    expect(t.onError).toHaveBeenCalledTimes(5);
    expect(t.load).toHaveBeenCalledTimes(mode === "manual" ? 2 : 3);
    expect(t.store.getStats()[0].lastError).toBeUndefined();
  });
});

it("gives a hanging read its own deadline and still reaches the source in the same lookup", async () => {
  const t = setup({ loadTimeoutMs: 400, validation: { timeoutMs: 1000 } });
  t.get.mockImplementation(() => new Promise(() => {}));
  expect((await t.lookup()).matchedDomain).toBe("bad.example");
  expect(t.load).toHaveBeenCalledTimes(1);
  expect(t.onError).toHaveBeenCalledTimes(1);
  expect(t.onError.mock.calls[0][0].error.message).toBe("Cache read timed out");
  expect(t.store.getStats()[0]).toMatchObject({ loadedFrom: "source", lastError: undefined });
  await t.lookup();
  expect(t.get).toHaveBeenCalledTimes(1);

  await t.store.refresh();
  expect(t.get).toHaveBeenCalledTimes(2);
  expect(t.load).toHaveBeenCalledTimes(2);
});

it("backs off a hanging read in manual mode without marking the source as failed", async () => {
  const t = setup({
    loadTimeoutMs: 20,
    validation: { timeoutMs: 100 },
    refresh: { mode: "manual" },
  });
  t.get.mockImplementation(() => new Promise(() => {}));
  for (let i = 0; i < 3; i++) expect((await t.lookup()).unavailable).toBe(true);
  expect(t.get).toHaveBeenCalledTimes(1);
  expect(t.onError).toHaveBeenCalledTimes(1);
  expect(t.load).not.toHaveBeenCalled();
  expect(t.store.getStats()[0].lastError).toBeUndefined();
});

it("ignores a result that arrives after the whole attempt timed out", async () => {
  const t = setup({
    loadTimeoutMs: 20,
    validation: { timeoutMs: 100 },
    refresh: { mode: "manual", intervalMs: hour },
  });
  await t.store.refresh();
  const { version } = t.store.getStats()[0];
  let release!: (value: unknown) => void;
  t.get.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
  vi.advanceTimersByTime(hour + 1);
  await t.lookup();
  release("not a pointer");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(t.onError).toHaveBeenCalledTimes(1);
  expect(t.store.getStats()[0]).toMatchObject({ version, loadedFrom: "source" });
});

it("loads from a cache that is slower than the lookup budget when no source load can follow", async () => {
  const values = new Map<string, unknown>();
  const set = async (key: string, value: unknown) => void values.set(key, value);
  const config: StoreOptions = {
    sources: { type: "loader", key: "slow-cache", load: async () => ["bad.example"] },
    refresh: { mode: "manual" },
  };
  const keyPrefix = crypto.randomUUID();
  const adapter = { get: async (key: string) => values.get(key), set };
  await createFilterStore({ ...config, cache: { keyPrefix, adapter } }).refresh();

  vi.resetModules();
  const isolate = await import("../src/core/store.js");
  const work: Promise<unknown>[] = [];
  const onError = vi.fn();
  const get = vi.fn(async (key: string) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return values.get(key);
  });
  const reader = isolate.createFilterStore({
    ...config,
    cache: { keyPrefix, adapter: { get, set } },
    loadTimeoutMs: 20,
    waitUntil: (promise) => work.push(promise),
    onError,
  });
  expect((await reader.lookup(["bad.example"])).unavailable).toBe(true);
  // The slow read already counts as a failure, so other lookups do not wait for another one.
  expect(onError.mock.calls.map(([event]) => event.error.message)).toEqual(["Cache read timed out"]);
  expect((await reader.lookup(["bad.example"])).unavailable).toBe(true);
  await Promise.all(work);
  expect((await reader.lookup(["bad.example"])).matchedDomain).toBe("bad.example");
  expect(get).toHaveBeenCalledTimes(2); // The pointer and its only part.
});

it("does not make later lookups wait for a hanging read in manual mode", async () => {
  const t = setup({
    loadTimeoutMs: 20,
    validation: { timeoutMs: 5000 },
    refresh: { mode: "manual" },
  });
  t.get.mockImplementationOnce(() => new Promise(() => {}));
  expect((await t.store.lookup(["bad.example"])).unavailable).toBe(true);
  expect(t.get).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1001);
  const started = performance.now();
  await t.store.lookup(["bad.example"]);
  expect(t.get).toHaveBeenCalledTimes(2);
  expect(performance.now() - started).toBeLessThan(1000);
});

it("retries a failing cache at least once a minute while it has no filter", async () => {
  const t = setup({ refresh: { mode: "manual" } });
  t.get.mockRejectedValue(new Error("cache down"));
  for (let i = 0; i < 15; i++) {
    await t.lookup();
    vi.advanceTimersByTime(60001);
  }
  expect(t.get).toHaveBeenCalledTimes(15);
});

it("limits the backoff to an hour once it has a filter", async () => {
  const t = setup({ refresh: { mode: "manual", intervalMs: 0 } });
  await t.store.refresh();
  t.get.mockRejectedValue(new Error("cache down"));
  for (let i = 0; i < 15; i++) {
    await t.lookup();
    vi.advanceTimersByTime(hour + 1);
  }
  await t.lookup();
  t.get.mockClear();
  vi.advanceTimersByTime(hour - 1000);
  await t.lookup();
  expect(t.get).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1001);
  await t.lookup();
  expect(t.get).toHaveBeenCalledTimes(1);
});

it("skips reads during backoff even when a source load is due", async () => {
  const t = setup({ refresh: { mode: "blocking", intervalMs: 0 } });
  t.get.mockRejectedValue(new Error("cache down"));
  await t.lookup();
  await t.lookup();
  expect(t.load).toHaveBeenCalledTimes(2);
  expect(t.get).toHaveBeenCalledTimes(1);
});

it("treats a malformed pointer as a cache failure and continues to the source", async () => {
  const t = setup();
  t.get.mockResolvedValue({ digest: "parsed by the client" });
  expect((await t.lookup()).matchedDomain).toBe("bad.example");
  expect(t.onError.mock.calls[0][0].error.message).toContain("unsupported type");
  t.get.mockClear();
  await t.lookup();
  expect(t.get).not.toHaveBeenCalled();
});

it("keeps polling the cache while the source is in backoff", async () => {
  const t = setup({ refresh: { intervalMs: hour } });
  t.load.mockRejectedValue(new Error("offline"));
  expect((await t.lookup()).unavailable).toBe(true);
  await expect(t.store.refresh()).rejects.toThrow();
  for (let i = 0; i < 12; i++) await expect(t.store.refresh()).rejects.toThrow();
  t.get.mockClear();
  t.load.mockClear();
  await t.lookup();
  expect(t.get).not.toHaveBeenCalled();
  vi.advanceTimersByTime(60001);
  await t.lookup();
  await t.lookup();
  expect(t.get).toHaveBeenCalledTimes(1);
  expect(t.load).not.toHaveBeenCalled();
});

it("finds a writer's first publication soon after a cold miss in manual mode", async () => {
  const values = new Map<string, unknown>();
  const adapter = {
    get: vi.fn(async (key: string) => values.get(key)),
    set: async (key: string, value: unknown) => void values.set(key, value),
  };
  const config: StoreOptions = {
    cache: { keyPrefix: crypto.randomUUID(), adapter },
    sources: { type: "loader", key: "cron", load: async () => ["bad.example"] },
    refresh: { mode: "manual" },
  };
  const reader = createFilterStore(config);
  expect((await reader.lookup(["bad.example"])).unavailable).toBe(true);
  vi.resetModules();
  await (await import("../src/core/store.js")).createFilterStore(config).refresh();
  adapter.get.mockClear();
  expect((await reader.lookup(["bad.example"])).unavailable).toBe(true);
  expect(adapter.get).not.toHaveBeenCalled();
  vi.advanceTimersByTime(60001);
  expect((await reader.lookup(["bad.example"])).matchedDomain).toBe("bad.example");
});

it("reports a failed or hanging write without delaying the source", async () => {
  const t = setup({ validation: { timeoutMs: 100 }, refresh: { intervalMs: 0 } });
  t.set.mockRejectedValueOnce(new Error("quota"));
  await t.lookup();
  expect(t.onError).toHaveBeenCalledTimes(1);
  expect(t.store.getStats()[0].lastError).toBeUndefined();
  t.set.mockRejectedValueOnce(new Error("quota"));
  await expect(t.store.refresh()).rejects.toThrow();
  expect(t.store.getStats()[0].lastError).toBe("quota");

  t.set.mockImplementationOnce(
    () => new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 150)),
  );
  await t.lookup();
  expect(t.onError.mock.lastCall?.[0].error.message).toBe("Filter load timed out");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(t.onError).toHaveBeenCalledTimes(3);
  expect(t.store.getStats()[0]).toMatchObject({ available: true, lastError: undefined });
  t.load.mockClear();
  await t.lookup();
  expect(t.load).toHaveBeenCalledTimes(1);
});

it("sends strings to a custom adapter unless binary encoding is enabled", async () => {
  for (const encoding of [undefined, "base64", "binary"] as const) {
    const types: string[] = [];
    const store = createFilterStore({
      cache: {
        keyPrefix: crypto.randomUUID(),
        encoding,
        adapter: {
          get: async () => null,
          set: async (_key, value) => void types.push(typeof value),
        },
      },
      sources: { type: "domains", domains: ["bad.example"] },
    });
    await store.refresh();
    expect(types).toEqual([encoding === "binary" ? "object" : "string", "string"]);
  }
  // @ts-expect-error JavaScript callers can supply an invalid encoding.
  expect(() => createFilterStore({ cache: { encoding: "hex" } })).toThrow(/encoding/);
  expect(() => createFilterStore({ cache: { chunkBytes: 7 } })).toThrow(/chunkBytes/);
});
