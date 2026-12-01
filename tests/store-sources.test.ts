import { describe, expect, it, vi } from "vitest";
import { addBloom, encodeArtifact, newBloom } from "../src/artifact.js";
import { buildFilter } from "../src/build.js";
import { digestBytes, writeCache } from "../src/core/cache.js";
import { createFilterStore, type StoreOptions } from "../src/core/store.js";

const options = (): StoreOptions => ({ cache: { keyPrefix: crypto.randomUUID() } });
const names = (count: number) => Array.from({ length: count }, (_, i) => `domain-${i}.example`);

function saturated(count: number) {
  const data = newBloom(count, 1e-9, "", Date.now());
  data.words.fill(0xffffffff);
  if (data.m % 32) data.words[data.words.length - 1] = 2 ** (data.m % 32) - 1;
  data.count = count;
  return encodeArtifact(data);
}

describe("Bloom acceptance", () => {
  it("rejects a saturated artifact and keeps serving the accepted one", async () => {
    let bytes = buildFilter(names(2000));
    const store = createFilterStore({
      ...options(),
      sources: { type: "loader", key: "bytes", load: async () => bytes },
      refresh: { mode: "manual" },
    });
    await store.refresh();
    const { version } = store.getStats()[0];
    bytes = saturated(2000);
    await expect(store.refresh()).rejects.toThrow();
    expect(store.getStats()[0]).toMatchObject({
      version,
      lastError: expect.stringContaining("false-positive rate 1 "),
    });
    expect((await store.lookup(["domain-7.example"])).matchedDomain).toBe("domain-7.example");
    expect((await store.lookup(["good.example"])).matchedDomain).toBeUndefined();
  });

  it("rejects an overfull filter below the absolute limit, and applies a custom limit", async () => {
    const overfull = newBloom(1000, 1e-9, "", 1);
    for (const name of names(2000)) addBloom(overfull, name);
    const load = (bytes: Uint8Array, validation = {}) =>
      createFilterStore({
        ...options(),
        sources: { type: "loader", key: "bytes", load: async () => bytes },
        falsePositiveRate: 1e-9,
        validation,
      }).lookup(["domain-1.example"]);
    const bytes = encodeArtifact(overfull);
    expect((await load(bytes, { maxFalsePositiveRate: 0.9 })).unavailable).toBe(true);
    const loose = buildFilter(names(2000), { falsePositiveRate: 0.001 });
    expect((await load(loose)).matchedDomain).toBe("domain-1.example");
    expect((await load(loose, { maxFalsePositiveRate: 0.0001 })).unavailable).toBe(true);
  });

  it("validates the limit and accepts runtime builds whose target equals it", async () => {
    for (const maxFalsePositiveRate of [0, 1, Number.NaN])
      expect(() => createFilterStore({ validation: { maxFalsePositiveRate } })).toThrow(RangeError);
    expect(() => createFilterStore({ falsePositiveRate: 0.02 })).toThrow(/maxFalsePositiveRate/);
    for (const rate of [0.01, 0.3]) {
      const store = createFilterStore({
        ...options(),
        sources: { type: "domains", domains: names(2000) },
        falsePositiveRate: rate,
        validation: { maxFalsePositiveRate: rate },
      });
      expect((await store.lookup(["domain-1.example"])).matchedDomain).toBe("domain-1.example");
    }
  });

  it("continues to the source in the same attempt after rejecting a cached artifact", async () => {
    const values = new Map<string, unknown>();
    const cache = {
      keyPrefix: crypto.randomUUID(),
      adapter: {
        get: async (key: string) => values.get(key),
        set: async (key: string, value: unknown) => void values.set(key, value),
      },
    };
    const url = "https://filters.example/a.bin";
    const good = buildFilter(names(2000));
    const onError = vi.fn();
    const fetcher = vi.fn(async () => new Response(Uint8Array.from(good)));
    const config: StoreOptions = {
      cache,
      sources: { type: "filter", url },
      fetch: fetcher,
      onError,
    };
    vi.resetModules();
    const writer = (await import("../src/core/store.js")).createFilterStore(config);
    await writer.refresh();
    // Replace the published artifact with a saturated one that has a valid digest and pointer.
    const bad = saturated(2000);
    const digest = await digestBytes(bad);
    const key = [...values.keys()].find((name) => name.split(":").length === 2) as string;
    const pointer = JSON.parse(String(values.get(key)).slice(4));
    const part = [...values.keys()].find((name) => name !== key) as string;
    values.set(key, `baf:${JSON.stringify({ ...pointer, digest, length: bad.length, etag: "bad" })}`);
    values.set(part.replace(pointer.digest, digest), `baf:${Buffer.from(bad).toString("base64")}`);

    const reader = createFilterStore(config);
    expect((await reader.lookup(["domain-1.example"])).matchedDomain).toBe("domain-1.example");
    expect(reader.getStats()[0]).toMatchObject({ loadedFrom: "source", lastError: undefined });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].error.message).toContain("false-positive rate");
  });
});

it("calls fetch without a receiver for lists, manifests and artifacts", async () => {
  const bytes = buildFilter(["a.example"], { source: "strict", builtAt: 100 });
  const sha256 = await digestBytes(bytes);
  const calls: string[] = [];
  async function platformFetch(this: unknown, input: RequestInfo | URL) {
    if (this !== undefined) throw new TypeError("Illegal invocation");
    const url = String(input);
    calls.push(url.slice(url.lastIndexOf("/")));
    if (url.endsWith("/list")) return new Response("b.example");
    if (url.endsWith(".bin")) return new Response(Uint8Array.from(bytes));
    const strict = { revision: 1, sha256, size: bytes.length, count: 1, builtAt: 100 };
    return Response.json({ strict });
  }
  const store = createFilterStore({
    ...options(),
    sources: ["strict", { type: "list", url: "https://filters.example/list" }],
    validation: { minDomains: 1 },
    presetBaseUrls: ["https://mirror.example"],
    fetch: platformFetch as typeof fetch,
  });
  await store.refresh();
  expect(calls.sort()).toEqual([`/${sha256}.bin`, "/list", "/manifest.json"].sort());
});

describe("preset state", () => {
  it.each([
    ["accepts a cached artifact with its own source tag and a revision", "strict", 7, true],
    ["ignores a cached artifact of another preset", "standard", 7, false],
    ["ignores a cached artifact without a revision", "strict", undefined, false],
  ] as const)("%s", async (_title, source, revision, accepted) => {
    const bytes = buildFilter(names(1200), { source });
    const entry = { bytes, digest: await digestBytes(bytes), fetchedAt: Date.now(), revision };
    const values = new Map<string, unknown>();
    const set = async (key: string, value: unknown) => void values.set(key, value);
    const get = async (key: string) => {
      // The first read reveals the slot key, under which the entry is then published.
      if (!values.size) await writeCache({ get, set }, key, entry, {});
      return values.get(key);
    };
    const onError = vi.fn();
    const store = createFilterStore({
      cache: { keyPrefix: crypto.randomUUID(), adapter: { get, set } },
      sources: "strict",
      refresh: { mode: "manual" },
      onError,
    });
    expect(await store.lookup(["domain-7.example"])).toMatchObject({
      matchedDomain: accepted ? "domain-7.example" : undefined,
      unavailable: !accepted,
    });
    expect(values.size).toBe(2);
    // Any other acceptance check would have reported its error.
    expect(onError).not.toHaveBeenCalled();
  });

  it("is not shared between different presetBaseUrls", async () => {
    const bytes = buildFilter(names(1200), { source: "strict", builtAt: 100 });
    const sha256 = await digestBytes(bytes);
    const strict = { revision: 1, sha256, size: bytes.length, count: 1200, builtAt: 100 };
    const prefix = options();
    const create = (...presetBaseUrls: string[]) =>
      createFilterStore({
        ...prefix,
        sources: "strict",
        presetBaseUrls,
        refresh: { mode: "manual" },
        fetch: async (input) =>
          String(input).endsWith(".bin")
            ? new Response(Uint8Array.from(bytes))
            : Response.json({ strict }),
      });
    const [first, second] = ["https://first.example", "https://second.example"];
    await create(first).refresh();
    const available = async (...urls: string[]) =>
      !(await create(...urls).lookup(["domain-7.example"])).unavailable;
    expect(await available(first)).toBe(true);
    expect(await available(second)).toBe(false);
    expect(await available(first, second)).toBe(false);
  });
});

describe("static domain lists", () => {
  const create = (domains: unknown, extra: StoreOptions = {}) =>
    createFilterStore({
      ...options(),
      ...extra,
      sources: { type: "domains", domains: domains as string[] },
    });

  it("throws a TypeError synchronously for a list that could never load", () => {
    for (const domains of [undefined, "a.example", [], ["# comment", " "], ["a.example", 5], [null]])
      expect(() => create(domains), JSON.stringify(domains)).toThrow(TypeError);
    expect(() => create(["good.example", "not/a.domain", "also bad"])).toThrow(/"not\/a\.domain"/);
    const three = names(3);
    const limits: [StoreOptions, RegExp][] = [
      [{ validation: { minDomains: 4 } }, /Domain count/],
      [{ validation: { maxDomains: 2 } }, /maxDomains/],
      [{ validation: { maxBytes: 20 } }, /maxBytes/],
      [{ runtimeBuildMaxDomains: 2 }, /runtimeBuildMaxDomains/],
    ];
    for (const [extra, message] of limits) {
      expect(() => create(three, extra)).toThrow(TypeError);
      expect(() => create(three, extra)).toThrow(message);
    }
    expect(() => create(three)).not.toThrow();
    expect(() =>
      create(["good.example", "not/a.domain"], { validation: { maxInvalidRatio: 0.5 } }),
    ).not.toThrow();
  });

  it("scans and hashes an array once, but checks it again for different limits", async () => {
    let reads = 0;
    const domains = new Proxy(names(5), {
      get(target, property, receiver) {
        if (property === "0") reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const prefix = options();
    expect((await create(domains, prefix).lookup(["domain-1.example"])).matchedDomain).toBeDefined();
    const first = reads;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++)
      expect((await create(domains, prefix).lookup(["domain-1.example"])).matchedDomain).toBeDefined();
    expect(reads).toBe(first);
    expect(() => create(domains, { validation: { minDomains: 6 } })).toThrow(TypeError);
    expect(() => create(domains, prefix)).not.toThrow();
    expect(reads).toBe(first + 1);
  });
});

describe("strict preset before its first artifact", () => {
  const offline: typeof fetch = async () => {
    throw new Error("offline");
  };

  it("uses the bundled snapshot for matches only, then accepts an unrelated strict artifact", async () => {
    // Older and much smaller than the snapshot: the fallback must not affect acceptance checks.
    const bytes = buildFilter(names(1200), { source: "strict", builtAt: 100 });
    const sha256 = await digestBytes(bytes);
    let fetcher = offline;
    const store = createFilterStore({
      ...options(),
      sources: "strict",
      presetBaseUrls: ["https://mirror.example"],
      fetch: (...args) => fetcher(...args),
    });
    const standard = createFilterStore({ ...options(), refresh: { mode: "manual" } });
    await standard.warmup();
    expect(await store.lookup(["mailinator.com"])).toEqual({
      matchedDomain: "mailinator.com",
      source: "standard",
      filterVersion: standard.getStats()[0].version,
      unavailable: false,
    });
    expect(await store.lookup(["unknown.example"])).toMatchObject({
      matchedDomain: undefined,
      unavailable: true,
    });
    expect(store.getStats()[0]).toMatchObject({ available: false, loadedFrom: undefined });

    fetcher = async (input) =>
      String(input).endsWith(".bin")
        ? new Response(Uint8Array.from(bytes))
        : Response.json({
            strict: { revision: 1, sha256, size: bytes.length, count: 1200, builtAt: 100 },
          });
    await store.refresh();
    expect(await store.lookup(["domain-1.example"])).toMatchObject({
      matchedDomain: "domain-1.example",
      source: "strict",
      filterVersion: sha256,
    });
    expect(await store.lookup(["mailinator.com"])).toMatchObject({
      matchedDomain: undefined,
      unavailable: false,
    });
  });

  it("stays unavailable without throwing when the store's limits reject the snapshot", async () => {
    for (const sources of ["strict", "standard"] as const) {
      const onError = vi.fn();
      const store = createFilterStore({
        ...options(),
        sources,
        validation: { minDomains: 900_000 },
        refresh: { mode: "manual" },
        onError,
      });
      for (let i = 0; i < 3; i++)
        expect(await store.lookup(["mailinator.com"])).toMatchObject({
          matchedDomain: undefined,
          unavailable: true,
        });
      expect(onError).toHaveBeenCalledTimes(sources === "standard" ? 1 : 0);
    }
  });
});
