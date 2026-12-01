import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailFilter, type EngineOptions } from "../src/core/engine.js";
import { createFilterStore, type StoreOptions } from "../src/core/store.js";

const url = "https://filters.example/list";
const hour = 3600000;

function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("state shared by re-created engines", () => {
  async function scenario(reuse: boolean) {
    const values = new Map<string, unknown>();
    const count = { fetch: 0, get: 0, set: 0 };
    const work: Promise<unknown>[] = [];
    const keyPrefix = crypto.randomUUID();
    let online = true;
    const create = () =>
      createEmailFilter({
        sources: { type: "list", url },
        refresh: { intervalMs: hour },
        waitUntil: (promise) => work.push(promise),
        cache: {
          keyPrefix,
          adapter: {
            get: async (key) => {
              count.get++;
              return values.get(key);
            },
            set: async (key, value) => {
              count.set++;
              values.set(key, value);
            },
          },
        },
        fetch: async () => {
          count.fetch++;
          if (!online) throw new Error("offline");
          return new Response("bad.example");
        },
      });
    const only = create();
    const check = async () => {
      expect((await (reuse ? only : create()).check("a@bad.example")).code).toBe("DISPOSABLE_EMAIL");
      await Promise.all(work.splice(0));
    };
    const steps: (typeof count)[] = [];
    const step = async () => {
      for (let i = 0; i < 5; i++) await check();
      steps.push({ ...count });
    };
    await step(); // Cold load, then four lookups from memory.
    online = false;
    vi.advanceTimersByTime(hour + 1);
    await step(); // Stale: one failed attempt, then backoff.
    vi.advanceTimersByTime(1001);
    await step(); // One retry, then a longer backoff.
    vi.advanceTimersByTime(1001);
    await step(); // Still in the two-second backoff.
    return steps;
  }

  it("makes the same calls with fresh adapters and fetch closures as one engine, with backoff", async () => {
    const recreated = await scenario(false);
    expect(recreated).toEqual(await scenario(true));
    expect(recreated.map((step) => step.fetch)).toEqual([1, 2, 3, 3]);
    expect(recreated[3].get).toBe(recreated[2].get);
    expect(recreated[3].set).toBe(recreated[0].set);
  });

  it("separates tenants by keyPrefix without a cache and evicts old states safely", async () => {
    const load = vi.fn(async () => ["bad.example"]);
    const create = (keyPrefix: string) =>
      createFilterStore({ cache: { keyPrefix }, sources: { type: "loader", key: "tenant", load } });
    const id = crypto.randomUUID();
    const first = create(id);
    await first.warmup();
    await create(id).warmup();
    expect(load).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 256; i++) await create(`${id}-${i}`).warmup();
    expect(load).toHaveBeenCalledTimes(257);
    expect((await first.lookup(["bad.example"])).matchedDomain).toBe("bad.example");
    expect(load).toHaveBeenCalledTimes(257);
    await create(id).warmup();
    expect(load).toHaveBeenCalledTimes(258);
  });

  it("counts simultaneous failures as one backoff step", async () => {
    vi.stubGlobal("WebSocketPair", class {});
    let fail!: (error: Error) => void;
    const outage = new Promise<string[]>((_, reject) => {
      fail = reject;
    });
    const load = vi.fn(() => outage);
    const cache = { keyPrefix: crypto.randomUUID() };
    const sources = { type: "loader" as const, key: "down", load };
    const stores = Array.from({ length: 8 }, () => createFilterStore({ cache, sources }));
    const warmups = Promise.all(stores.map((store) => store.warmup()));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(8));
    fail(new Error("offline"));
    await warmups;
    vi.advanceTimersByTime(1001);
    await stores[0].warmup();
    expect(load).toHaveBeenCalledTimes(9);
  });

  it.each(["source", "cache"] as const)(
    "keeps the longer %s backoff when an older attempt times out",
    async (part) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.stubGlobal("WebSocketPair", class {});
      const started = gate();
      const failing = vi.fn(async (): Promise<never> => {
        throw new Error("down");
      });
      failing.mockImplementationOnce(() => {
        started.open();
        return new Promise(() => {});
      });
      const store = createFilterStore({
        cache: {
          keyPrefix: crypto.randomUUID(),
          adapter: { get: part === "cache" ? failing : () => null, set: () => {} },
        },
        sources: {
          type: "loader",
          key: "flaky",
          load: part === "source" ? failing : async () => ["bad.example"],
        },
        refresh: { mode: "blocking", intervalMs: 0 },
        validation: { timeoutMs: 1000 },
      });
      const callsAfter = async (ms: number) => {
        vi.advanceTimersByTime(ms);
        failing.mockClear();
        await store.warmup();
        return failing.mock.calls.length;
      };
      const hanging = Promise.allSettled([store.refresh()]);
      await started.opened;
      for (let i = 0; i < 4; i++) await Promise.allSettled([store.refresh()]);
      expect(failing).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(1000);
      await hanging;

      // The fourth quick failure set an eight-second wait, and one second of it has passed.
      expect(await callsAfter(6999)).toBe(0);
      expect(await callsAfter(1)).toBe(1);
      expect(await callsAfter(15999)).toBe(0);
      expect(await callsAfter(1)).toBe(1);
    },
  );
});

describe("overlapping attempts for a source without revisions", () => {
  const domains = ["old.example", "new.example"];
  type Load = () => Promise<string[]>;

  function setup() {
    const values = new Map<string, unknown>();
    const get = vi.fn(async (key: string) => values.get(key));
    const set = async (key: string, value: unknown) => void values.set(key, value);
    const keyPrefix = crypto.randomUUID();
    const config = (load: Load): StoreOptions => ({
      cache: { keyPrefix, adapter: { get, set } },
      sources: { type: "loader", key: "raced", load },
    });
    const otherIsolate = async (load: Load, extra: StoreOptions = {}) => {
      vi.resetModules();
      const { createFilterStore } = await import("../src/core/store.js");
      return createFilterStore({ ...config(load), ...extra });
    };
    return {
      keyPrefix,
      values,
      get,
      config,
      publish: async (domain: string) => (await otherIsolate(async () => [domain])).refresh(),
      async cached() {
        const reader = await otherIsolate(async () => [], { refresh: { mode: "manual" } });
        return (await reader.lookup(domains)).matchedDomain;
      },
    };
  }

  it.each([
    ["lookup", "refresh", "load"],
    ["refresh", "lookup", "load"],
    ["refresh", "load", "lookup"],
  ] as const)("keeps and stores what refresh() loads (order: %s, %s, %s)", async (...order) => {
    vi.stubGlobal("WebSocketPair", class {});
    const t = setup();
    await t.publish("old.example");
    vi.advanceTimersByTime(1);
    const reads = { refresh: gate(), lookup: gate() };
    const readsStarted = { refresh: gate(), lookup: gate() };
    for (const name of ["refresh", "lookup"] as const)
      t.get.mockImplementationOnce(async (key) => {
        const value = t.values.get(key);
        readsStarted[name].open();
        await reads[name].opened;
        return value;
      });
    const loadStarted = gate();
    const loaded = gate<string[]>();
    const store = createFilterStore({
      ...t.config(() => {
        loadStarted.open();
        return loaded.opened;
      }),
      refresh: { mode: "manual" },
    });
    const refreshed = store.refresh();
    await readsStarted.refresh.opened;
    const lookup = store.lookup(domains);
    await readsStarted.lookup.opened;

    const steps = {
      async lookup() {
        reads.lookup.open();
        await lookup;
      },
      async refresh() {
        reads.refresh.open();
        await loadStarted.opened;
      },
      async load() {
        loaded.open(["new.example"]);
        await refreshed;
      },
    };
    for (const step of order) await steps[step]();
    expect((await store.lookup(domains)).matchedDomain).toBe("new.example");
    expect(store.getStats()[0].loadedFrom).toBe("source");
    expect(await t.cached()).toBe("new.example");
  });

  it.each(["cache read", "source load"])(
    "refresh() stores the current data when a store without a cache installs it during the %s",
    async (phase) => {
      const t = setup();
      const started = gate();
      const resume = gate();
      const hold = async () => {
        started.open();
        await resume.opened;
      };
      if (phase === "cache read") t.get.mockImplementationOnce(hold);
      const writer = createFilterStore(
        t.config(async () => {
          if (phase === "cache read") return ["new.example"];
          await hold();
          return ["old.example"];
        }),
      );
      const refreshed = writer.refresh();
      await started.opened;
      const other = createFilterStore({
        ...t.config(async () => ["new.example"]),
        cache: { keyPrefix: t.keyPrefix },
      });
      expect((await other.lookup(domains)).matchedDomain).toBe("new.example");
      expect(t.values.size).toBe(0);
      resume.open();
      await refreshed;
      expect((await writer.lookup(domains)).matchedDomain).toBe("new.example");
      expect(await t.cached()).toBe("new.example");
    },
  );

  it.each(["lookup", "refresh"] as const)(
    "does not roll back newer data from the cache when a slow %s() finishes",
    async (method) => {
      vi.stubGlobal("WebSocketPair", class {});
      const t = setup();
      const started = gate();
      const loaded = gate<string[]>();
      const store = createFilterStore({
        ...t.config(() => {
          started.open();
          return loaded.opened;
        }),
        loadTimeoutMs: 60000,
      });
      const slow = store[method](domains);
      await started.opened;
      vi.advanceTimersByTime(1);
      await t.publish("new.example");
      expect((await store.lookup(domains)).matchedDomain).toBe("new.example");
      expect(store.getStats()[0].loadedFrom).toBe("cache");
      vi.advanceTimersByTime(1);
      loaded.open(["old.example"]);
      await slow;
      expect((await store.lookup(domains)).matchedDomain).toBe("new.example");
      expect(await t.cached()).toBe("new.example");
    },
  );
});

describe("source loads that start in a different order than their attempts", () => {
  // The refresh is the first attempt, but its held cache read makes its load start later.
  function setup() {
    vi.stubGlobal("WebSocketPair", class {});
    const values = new Map<string, unknown>();
    const read = gate();
    const readStarted = gate();
    const get = vi
      .fn(async (key: string): Promise<unknown> => values.get(key))
      .mockImplementationOnce(async () => {
        readStarted.open();
        await read.opened;
      });
    const set = async (key: string, value: unknown) => void values.set(key, value);
    const load = vi.fn(async (): Promise<string[]> => ["old.example"]);
    const onError = vi.fn();
    const config: StoreOptions = {
      cache: { keyPrefix: crypto.randomUUID(), adapter: { get, set } },
      sources: { type: "loader", key: "reordered", load },
      loadTimeoutMs: 60000,
      onError,
    };
    const store = createFilterStore(config);
    const match = async (target = store) =>
      (await target.lookup(["old.example", "new.example"])).matchedDomain;
    return {
      store,
      load,
      onError,
      match,
      releaseRead: () => read.open(),
      readStarted: readStarted.opened,
      async cached() {
        vi.resetModules();
        const isolate = await import("../src/core/store.js");
        return match(isolate.createFilterStore({ ...config, refresh: { mode: "manual" } }));
      },
    };
  }

  it("keeps the data from the load that started last", async () => {
    const t = setup();
    const refreshed = t.store.refresh();
    await t.readStarted;
    expect(await t.match()).toBe("old.example");
    t.load.mockResolvedValue(["new.example"]);
    t.releaseRead();
    await refreshed;
    expect(await t.match()).toBe("new.example");
    expect(await t.cached()).toBe("new.example");
  });

  it("does not let a load that started first replace newer data", async () => {
    const t = setup();
    const refreshed = t.store.refresh();
    await t.readStarted;
    const old = gate<string[]>();
    const oldStarted = gate();
    t.load.mockImplementationOnce(() => {
      oldStarted.open();
      return old.opened;
    });
    const warmup = t.store.warmup();
    await oldStarted.opened;
    t.load.mockResolvedValue(["new.example"]);
    t.releaseRead();
    await refreshed;
    old.open(["old.example"]);
    await warmup;
    expect(await t.match()).toBe("new.example");
    expect(await t.cached()).toBe("new.example");
  });

  it("reports a failure of the load that started last", async () => {
    const t = setup();
    const refreshed = t.store.refresh();
    await t.readStarted;
    await t.match();
    t.load.mockRejectedValue(new Error("source down"));
    t.releaseRead();
    await expect(refreshed).rejects.toThrow();
    expect(t.onError).toHaveBeenCalledTimes(1);
    expect(t.store.getStats()[0].lastError).toBe("source down");
  });
});

describe("cache writes that finish out of order", () => {
  function setup() {
    const values = new Map<string, unknown>();
    const get = async (key: string) => values.get(key);
    const set = vi.fn(async (key: string, value: unknown) => void values.set(key, value));
    const keyPrefix = crypto.randomUUID();
    const config = (load: () => Promise<string[]>): StoreOptions => ({
      cache: { keyPrefix, adapter: { get, set } },
      sources: { type: "loader", key: "written", load },
      loadTimeoutMs: 60000,
    });
    const otherIsolate = async (load: () => Promise<string[]>, extra: StoreOptions = {}) => {
      vi.resetModules();
      const isolate = await import("../src/core/store.js");
      return isolate.createFilterStore({ ...config(load), ...extra });
    };
    return {
      values,
      set,
      config,
      publish: async (domain: string) => (await otherIsolate(async () => [domain])).refresh(),
      async cached(names: string[]) {
        const reader = await otherIsolate(async () => [], { refresh: { mode: "manual" } });
        return (await reader.lookup(names)).matchedDomain;
      },
    };
  }

  it("leaves the accepted data in the cache after a slow write of older data", async () => {
    const t = setup();
    const write = gate();
    const writeStarted = gate();
    t.set.mockImplementationOnce(async (key, value) => {
      writeStarted.open();
      await write.opened;
      t.values.set(key, value);
    });
    const load = vi.fn(async () => ["new.example"]).mockResolvedValueOnce(["old.example"]);
    const store = createFilterStore(t.config(load));
    const warmup = store.warmup();
    await writeStarted.opened;
    vi.advanceTimersByTime(1);
    await store.refresh();
    write.open();
    await warmup;
    expect(await t.cached(["old.example", "new.example"])).toBe("new.example");
  });

  it("does not let a refresh() that lost a race replace a newer entry", async () => {
    vi.stubGlobal("WebSocketPair", class {});
    const t = setup();
    const started = gate();
    const loaded = gate<string[]>();
    const store = createFilterStore(
      t.config(() => {
        started.open();
        return loaded.opened;
      }),
    );
    const refreshed = store.refresh();
    await started.opened;
    vi.advanceTimersByTime(1);
    await t.publish("first.example");
    expect((await store.lookup(["first.example"])).matchedDomain).toBe("first.example");
    vi.advanceTimersByTime(1);
    await t.publish("second.example");
    vi.advanceTimersByTime(1);
    loaded.open(["old.example"]);
    await refreshed;
    expect(await t.cached(["old.example", "first.example", "second.example"])).toBe("second.example");
  });

  it("installs a refresh() after the clock was set back", async () => {
    const t = setup();
    vi.setSystemTime(Date.now() + 1000);
    await t.publish("old.example");
    const store = createFilterStore({
      ...t.config(async () => ["new.example"]),
      refresh: { mode: "manual" },
    });
    expect((await store.lookup(["old.example"])).matchedDomain).toBe("old.example");
    vi.setSystemTime(Date.now() - 30000);
    await store.refresh();
    expect((await store.lookup(["new.example"])).matchedDomain).toBe("new.example");
  });
});

describe("a waitUntil callback that throws", () => {
  function setup(load: () => Promise<string[]>, extra: EngineOptions = {}) {
    const error = new Error("called outside a request scope");
    const onError = vi.fn();
    const engine = createEmailFilter({
      cache: { keyPrefix: crypto.randomUUID() },
      sources: { type: "loader", key: "deferred", load },
      refresh: { intervalMs: hour },
      waitUntil: () => {
        throw error;
      },
      onError,
      ...extra,
    });
    const expectReport = () => expect(onError.mock.calls).toEqual([[{ source: "waitUntil", error }]]);
    return { engine, onError, expectReport };
  }

  it.each([
    ["allow", undefined],
    ["block", "FILTER_UNAVAILABLE"],
  ] as const)(
    "follows failureMode %s when a cold load exceeds loadTimeoutMs",
    async (failureMode, code) => {
      const loaded = gate<string[]>();
      const { engine, expectReport } = setup(() => loaded.opened, { failureMode, loadTimeoutMs: 5 });
      expect((await engine.check("a@bad.example")).code).toBe(code);
      expectReport();
      loaded.open(["bad.example"]);
      await vi.waitFor(() => expect(engine.getStats()[0].available).toBe(true));
    },
  );

  it("reports an async callback that rejects", async () => {
    const error = new Error("called outside a request scope");
    const loaded = gate<string[]>();
    const { engine, onError } = setup(() => loaded.opened, {
      loadTimeoutMs: 5,
      waitUntil: async () => {
        throw error;
      },
    });
    expect((await engine.check("a@bad.example")).allowed).toBe(true);
    await vi.waitFor(() => expect(onError.mock.calls).toEqual([[{ source: "waitUntil", error }]]));
    loaded.open(["bad.example"]);
    await vi.waitFor(() => expect(engine.getStats()[0].available).toBe(true));
  });

  it("does not stop the background refresh of an accepted filter", async () => {
    const loaded = gate<string[]>();
    const load = vi.fn(() => loaded.opened).mockResolvedValueOnce(["bad.example"]);
    const { engine, expectReport } = setup(load);
    await engine.warmup();
    vi.advanceTimersByTime(hour);
    expect((await engine.check("a@bad.example")).code).toBe("DISPOSABLE_EMAIL");
    expectReport();
    loaded.open(["bad.example", "worse.example"]);
    await vi.waitFor(() => expect(engine.getStats()[0].count).toBe(2));
  });
});

describe("secondary storage binding", () => {
  const storage = (get = vi.fn((_key: string): unknown => null)) => ({
    get,
    set: vi.fn((_key: string, _value: string) => {}),
  });
  const config = (extra: EngineOptions = {}): EngineOptions => ({
    sources: { type: "loader", key: "bound", load: async () => ["bad.example"] },
    refresh: { intervalMs: hour, mode: "manual" },
    cache: { keyPrefix: crypto.randomUUID(), useSecondaryStorage: true },
    ...extra,
  });

  it("keeps the state, consults a newly bound cache once, and ignores later rebinding", async () => {
    const options = config();
    const engine = createEmailFilter(options);
    await engine.refresh();
    const first = storage();
    engine.bindSecondaryStorage(first);
    expect(engine.getStats()[0].available).toBe(true);
    expect((await engine.check("a@bad.example")).code).toBe("DISPOSABLE_EMAIL");
    expect(first.get).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      const next = storage();
      const recreated = createEmailFilter(options);
      for (const target of [engine, recreated]) {
        target.bindSecondaryStorage(next);
        expect((await target.check("a@bad.example")).code).toBe("DISPOSABLE_EMAIL");
      }
      expect(next.get).not.toHaveBeenCalled();
      expect(next.set).not.toHaveBeenCalled();
    }
    const later = storage();
    engine.bindSecondaryStorage(later);
    vi.advanceTimersByTime(hour + 1);
    await engine.check("a@bad.example");
    expect(later.get).toHaveBeenCalledTimes(1);
    expect(first.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    { useSecondaryStorage: undefined, custom: false, used: "none" },
    { useSecondaryStorage: false, custom: false, used: "none" },
    { useSecondaryStorage: true, custom: false, used: "secondary" },
    { useSecondaryStorage: true, custom: true, used: "custom" },
    { useSecondaryStorage: undefined, custom: true, used: "custom" },
  ])(
    "uses storage: $used (useSecondaryStorage: $useSecondaryStorage, custom adapter: $custom)",
    async ({ useSecondaryStorage, custom, used }) => {
      const storages = { secondary: storage(), custom: storage() };
      const adapter = custom ? storages.custom : undefined;
      const keyPrefix = crypto.randomUUID();
      const engine = createEmailFilter(config({ cache: { keyPrefix, useSecondaryStorage, adapter } }));
      engine.bindSecondaryStorage(storages.secondary);
      await engine.refresh();
      for (const [name, { get, set }] of Object.entries(storages)) {
        expect(get).toHaveBeenCalledTimes(name === used ? 1 : 0);
        expect(set).toHaveBeenCalledTimes(name === used ? 2 : 0);
      }
    },
  );

  it("consults a newly bound cache even while the source is in backoff", async () => {
    const values = new Map<string, unknown>();
    const shared = {
      get: (key: string) => values.get(key) ?? null,
      set: (key: string, value: string) => void values.set(key, value),
    };
    const options = config({
      refresh: { mode: "background" },
      cache: {
        keyPrefix: crypto.randomUUID(),
        useSecondaryStorage: true,
        encoding: "binary", // Ignored: secondary storage accepts only strings.
      },
    });
    vi.resetModules();
    const writer = (await import("../src/core/engine.js")).createEmailFilter(options);
    writer.bindSecondaryStorage(shared);
    await writer.refresh();
    expect([...values.values()].every((value) => typeof value === "string")).toBe(true);

    const reader = createEmailFilter({
      ...options,
      sources: {
        type: "loader",
        key: "bound",
        load: async () => {
          throw new Error("offline");
        },
      },
    });
    await reader.warmup();
    expect(reader.getStats()[0]).toMatchObject({ available: false, lastError: "offline" });
    reader.bindSecondaryStorage(shared);
    expect((await reader.check("a@bad.example")).code).toBe("DISPOSABLE_EMAIL");
    expect(reader.getStats()[0].loadedFrom).toBe("cache");
  });

  it("writes to a bound cache although a refresh without storage is already running", async () => {
    let finish!: (domains: string[]) => void;
    const domains = new Promise<string[]>((resolve) => {
      finish = resolve;
    });
    const load = vi.fn(() => domains);
    const engine = createEmailFilter(config({ sources: { type: "loader", key: "bound", load } }));
    const unbound = engine.refresh();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const bound = storage();
    engine.bindSecondaryStorage(bound);
    const persisted = engine.refresh();
    await vi.waitFor(() => expect(bound.get).toHaveBeenCalledTimes(1));
    finish(["bad.example"]);
    await Promise.all([unbound, persisted]);
    expect(bound.set).toHaveBeenCalled();
  });
});

describe("loads in progress in workerd", () => {
  it("ignores an expired marker, and only its own attempt clears a marker", async () => {
    vi.stubGlobal("WebSocketPair", class {});
    const pending: ((domains: string[]) => void)[] = [];
    const work: Promise<unknown>[] = [];
    let hang = false;
    const load = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          if (hang) pending.push(resolve);
          else resolve(["bad.example"]);
        }),
    );
    const cache = { keyPrefix: crypto.randomUUID() };
    const lookup = () =>
      createFilterStore({
        cache,
        sources: { type: "loader", key: "killed", load },
        refresh: { intervalMs: 0 },
        validation: { timeoutMs: 5000 },
        waitUntil: (promise) => work.push(promise),
      }).lookup(["bad.example"]);
    await lookup();
    hang = true;
    for (let i = 0; i < 3; i++) expect((await lookup()).matchedDomain).toBe("bad.example");
    expect(load).toHaveBeenCalledTimes(2);

    // Only Date advances, so the first attempt's own timeout does not fire, as in a killed request.
    vi.advanceTimersByTime(5000);
    for (let i = 0; i < 3; i++) await lookup();
    expect(load).toHaveBeenCalledTimes(3);

    pending[0](["bad.example"]);
    await work[0];
    await lookup();
    expect(load).toHaveBeenCalledTimes(3);

    pending[1](["bad.example"]);
    await Promise.all(work);
    await lookup();
    expect(load).toHaveBeenCalledTimes(4);
    pending[2](["bad.example"]);
    await Promise.all(work);
  });
});
