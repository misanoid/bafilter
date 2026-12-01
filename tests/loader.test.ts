import { describe, expect, it, vi } from "vitest";
import { buildFilter } from "../src/build.js";
import { digestBytes } from "../src/core/cache.js";
import { createFilterStore, type StoreOptions } from "../src/core/store.js";

const options = (): StoreOptions => ({
  cache: { keyPrefix: crypto.randomUUID() },
});
const url = "https://filters.example/list";

describe("filter source lifecycle", () => {
  it("keeps a positive slot decision even if another slot fails, and reports unresolved misses", async () => {
    const store = createFilterStore({
      ...options(),
      sources: [
        {
          type: "domains",
          domains: ["DISPOSABLE.example", "disposable.example"],
        },
        {
          type: "loader",
          key: "broken",
          load: async () => {
            throw new Error("offline");
          },
        },
      ],
    });
    expect((await store.lookup(["disposable.example"])).matchedDomain).toBe("disposable.example");
    expect((await store.lookup(["good.example"])).unavailable).toBe(true);
    expect(store.getStats()).toMatchObject([
      { count: 1, available: true },
      { available: false, lastError: "offline" },
    ]);
  });

  it("falls back to a mirror, sends its own ETag and retains the old accepted version on shrink", async () => {
    let cycle = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (input === url) {
        expect(new Headers(init?.headers).get("if-none-match")).toBe(null);
        return new Response(null, { status: 503 });
      }
      const tag = new Headers(init?.headers).get("if-none-match");
      if (!cycle++) {
        expect(tag).toBe(null);
        return new Response("# comment\na.example\nb.example\nc.example\n", {
          headers: { etag: "v1" },
        });
      }
      expect(tag).toBe("v1");
      return cycle === 2 ? new Response(null, { status: 304 }) : new Response("different.example\n");
    });
    const store = createFilterStore({
      ...options(),
      sources: { type: "list", url: [url, `${url}-mirror`] },
      fetch: fetcher,
      refresh: { mode: "manual" },
    });
    expect((await store.lookup(["a.example"])).unavailable).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(0);
    await store.refresh();
    const version = store.getStats()[0].version;
    await store.refresh();
    await expect(store.refresh()).rejects.toThrow();
    expect(store.getStats()[0]).toMatchObject({
      version,
      count: 3,
      lastError: expect.stringContaining("shrank"),
    });
  });

  it("enforces incoming byte and invalid-row limits before installing a source", async () => {
    const store = createFilterStore({
      ...options(),
      sources: { type: "list", url },
      validation: { maxBytes: 300 },
      fetch: async () => new Response("a".repeat(301)),
    });
    expect((await store.lookup(["mail.example"])).unavailable).toBe(true);
    expect(store.getStats()[0].lastError).toContain("maxBytes");
    const invalid = createFilterStore({
      ...options(),
      sources: {
        type: "loader",
        key: "invalid",
        load: async () => ["good.example", "not/a.domain"],
      },
    });
    expect((await invalid.lookup(["good.example"])).unavailable).toBe(true);
    expect(invalid.getStats()[0].lastError).toContain("maxInvalidRatio");
  });

  it("shares a single flight in Node and isolates different acceptance policies", async () => {
    const o = options();
    const load = vi.fn(async () => ["one.example"]);
    const source = { type: "loader" as const, key: "shared", load };
    const stores = Array.from({ length: 3 }, () => createFilterStore({ ...o, sources: source }));
    await Promise.all(stores.map((store) => store.lookup(["one.example"])));
    expect(load).toHaveBeenCalledTimes(1);
    const strict = createFilterStore({
      ...o,
      sources: source,
      validation: { minDomains: 2 },
    });
    expect((await strict.lookup(["one.example"])).unavailable).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("applies one request deadline across missing slots and can recover from a hung loader", async () => {
    const o = options();
    const pending: Promise<unknown>[] = [];
    let resolveLoad!: (value: string[]) => void;
    const delayed = new Promise<string[]>((resolve) => {
      resolveLoad = resolve;
    });
    const store = createFilterStore({
      ...o,
      loadTimeoutMs: 10,
      waitUntil: (promise) => pending.push(promise),
      validation: { timeoutMs: 1000 },
      sources: [
        { type: "domains", domains: ["fast.example"] },
        { type: "loader", key: "slow", load: () => delayed },
      ],
    });
    await expect(store.lookup(["fast.example"])).resolves.toMatchObject({
      matchedDomain: "fast.example",
    });
    await expect(store.lookup(["slow.example"])).resolves.toMatchObject({
      unavailable: true,
    });
    expect(pending).toHaveLength(2);
    resolveLoad(["slow.example"]);
    await Promise.all(pending);
    await expect(store.lookup(["slow.example"])).resolves.toMatchObject({
      matchedDomain: "slow.example",
    });
  });

  it("publishes new preset ETags only after verifying immutable bytes and monotonic revision", async () => {
    const builtAt = 100;
    const a = buildFilter(["a.example"], { source: "strict", builtAt });
    const b = buildFilter(["b.example"], { source: "strict", builtAt });
    const hashes = await Promise.all([digestBytes(a), digestBytes(b)]);
    let rev = 1;
    let manifest = 0;
    let file = 0;
    const seenTags: (string | null)[] = [];
    const store = createFilterStore({
      ...options(),
      sources: "strict",
      refresh: { mode: "manual" },
      validation: { minDomains: 1 },
      presetBaseUrls: ["https://mirror.example"],
      fetch: async (input, init) => {
        if (String(input).endsWith("/manifest.json")) {
          seenTags.push(new Headers(init?.headers).get("if-none-match"));
          return Response.json(
            {
              strict: {
                revision: rev,
                sha256: hashes[manifest],
                size: a.length,
                count: 1,
                builtAt,
              },
            },
            { headers: { etag: `rev${rev}` } },
          );
        }
        expect(String(input)).toMatch(new RegExp(`/strict/${hashes[manifest]}\\.bin$`));
        return new Response(Uint8Array.from(file === 0 ? a : b));
      },
    });
    await store.refresh();
    rev = 2;
    manifest = 1;
    await expect(store.refresh()).rejects.toThrow();
    expect((await store.lookup(["a.example"])).matchedDomain).toBe("a.example");
    file = 1;
    await store.refresh();
    expect((await store.lookup(["b.example"])).matchedDomain).toBe("b.example");
    rev = 1;
    await expect(store.refresh()).rejects.toThrow();
    rev = 2;
    manifest = 0;
    await expect(store.refresh()).rejects.toThrow();
    expect(seenTags).toEqual([null, "rev1", "rev1", "rev2", "rev2"]);
  });

  it("polls fresh cache data in manual mode from an isolate that shares only cache storage", async () => {
    const values = new Map<string, string | Uint8Array>();
    const adapter = () => ({
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string | Uint8Array) => {
        values.set(key, value);
      },
    });
    vi.resetModules();
    const otherIsolate = await import("../src/core/store.js");
    expect(otherIsolate.createFilterStore).not.toBe(createFilterStore);
    let domain = "first.example";
    const load = vi.fn(async () => [domain]);
    const config = {
      sources: { type: "loader" as const, key: "cron", load },
      refresh: { mode: "manual" as const, intervalMs: 0 },
    };
    const writer = otherIsolate.createFilterStore({
      ...config,
      cache: { adapter: adapter() },
    });
    const reader = createFilterStore({
      ...config,
      cache: { adapter: adapter() },
    });
    expect((await reader.lookup([domain])).unavailable).toBe(true);
    await writer.refresh();
    expect((await reader.lookup([domain])).matchedDomain).toBe(domain);
    domain = "next.example";
    await new Promise((resolve) => setTimeout(resolve, 2));
    await writer.refresh();
    expect((await reader.lookup([domain])).matchedDomain).toBe(domain);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("returns stale results in background mode and hands the refresh to waitUntil", async () => {
    let domain = "first.example";
    const work: Promise<unknown>[] = [];
    const store = createFilterStore({
      ...options(),
      sources: { type: "loader", key: "bg", load: async () => [domain] },
      refresh: { mode: "background", intervalMs: 0 },
      waitUntil: (p) => work.push(p),
    });
    expect((await store.lookup([domain])).matchedDomain).toBe(domain);
    domain = "next.example";
    expect((await store.lookup(["first.example"])).matchedDomain).toBe("first.example");
    await Promise.all(work);
    expect(work).toHaveLength(1);
    expect((await store.lookup([domain])).matchedDomain).toBe(domain);
    await Promise.all(work);
  });
});

it("isolates the same URL per keyPrefix when tenants' fetch implementations return different data", async () => {
  const sources = { type: "list" as const, url };
  const a = createFilterStore({
    ...options(),
    sources,
    fetch: async () => new Response("tenant-a.example"),
  });
  const b = createFilterStore({
    ...options(),
    sources,
    fetch: async () => new Response("tenant-b.example"),
  });
  expect((await a.lookup(["tenant-a.example"])).matchedDomain).toBe("tenant-a.example");
  expect((await b.lookup(["tenant-a.example"])).matchedDomain).toBeUndefined();
  expect((await b.lookup(["tenant-b.example"])).matchedDomain).toBe("tenant-b.example");
});

it("keeps the bundled snapshot when a stale mirror advertises an older preset", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      standard: { revision: 1, sha256: "f".repeat(64), size: 400, count: 1000, builtAt: 1 },
    }),
  );
  const store = createFilterStore({
    ...options(),
    sources: "standard",
    refresh: { mode: "manual" },
    fetch: fetcher,
    presetBaseUrls: ["https://mirror.example"],
  });
  await store.warmup();
  expect(store.getStats()[0].loadedFrom).toBe("snapshot");
  await expect(store.refresh()).rejects.toThrow();
  expect(store.getStats()[0]).toMatchObject({
    loadedFrom: "snapshot",
    lastError: expect.stringContaining("older"),
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
