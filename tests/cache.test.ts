import { afterEach, describe, expect, it, vi } from "vitest";
import { digestBytes, fromBase64, readCache, writeCache } from "../src/core/cache.js";

type Value = Uint8Array | string;

function memory() {
  const values = new Map<string, Value>();
  const writes: string[] = [];
  return {
    values,
    writes,
    get: async (key: string): Promise<unknown> => values.get(key),
    set: async (key: string, value: Value) => {
      writes.push(key);
      values.set(key, value);
    },
  };
}

async function entry(bytes: Uint8Array) {
  return { bytes, digest: await digestBytes(bytes), fetchedAt: Date.now(), revision: 9 };
}

afterEach(() => {
  vi.useRealTimers();
});

describe.each(["base64", "binary"] as const)("%s encoding", (encoding) => {
  it("validates immutable chunks before accepting a pointer", async () => {
    const adapter = memory();
    const { values, writes } = adapter;
    const data = await entry(Uint8Array.from({ length: 81 }, (_, i) => i));
    const options = { chunkBytes: 20, encoding };
    await writeCache(adapter, "slot", data, options);
    expect(writes.at(-1)).toBe("slot");
    for (const key of writes.slice(0, -1)) {
      expect(typeof values.get(key)).toBe(encoding === "base64" ? "string" : "object");
      expect(values.get(key)?.length).toBeLessThanOrEqual(20);
    }
    expect(await readCache(adapter, "slot", 200)).toMatchObject(data);
    const middle = writes[1];
    const saved = values.get(middle);
    if (!saved) throw new Error("Missing middle chunk");
    values.delete(middle);
    expect(await readCache(adapter, "slot", 200)).toBeUndefined();
    values.set(
      middle,
      typeof saved === "string"
        ? saved.slice(0, 4) + "A".repeat(saved.length - 4)
        : new Uint8Array(saved.length),
    );
    expect(await readCache(adapter, "slot", 200)).toBeUndefined();
    values.set(middle, saved);
    expect(await readCache(adapter, "slot", 80)).toBeUndefined();
    const oldPointer = values.get("slot");
    const bad = {
      get: adapter.get,
      set: async (key: string) => {
        if (key !== "slot") throw new Error("quota");
      },
    };
    await expect(writeCache(bad, "slot", data, options)).rejects.toThrow("quota");
    expect(values.get("slot")).toBe(oldPointer);
  });
});

it("writes strings by default and follows the pointer's encoding for ArrayBuffer chunks", async () => {
  const data = await entry(Uint8Array.of(1, 2, 3));
  const text = memory();
  await writeCache(text, "slot", data, {});
  expect([...text.values.values()].every((value) => typeof value === "string")).toBe(true);

  const binary = memory();
  await writeCache(binary, "slot", data, { encoding: "binary" });
  const adapter = {
    ...binary,
    get: async (key: string) => {
      const value = binary.values.get(key);
      return value instanceof Uint8Array ? Uint8Array.from(value).buffer : value;
    },
  };
  expect(await readCache(adapter, "slot", 100)).toMatchObject(data);
});

it("round-trips through a client that returns JSON.parse(value), or the raw string if parsing fails", async () => {
  const store = memory();
  const parsed = vi.fn();
  const adapter = {
    ...store,
    get: async (key: string) => {
      const value = store.values.get(key) ?? null;
      try {
        const result = JSON.parse(value as string);
        if (value !== null) parsed(value);
        return result;
      } catch {
        return value;
      }
    },
  };
  // Each 3-byte chunk is a valid JSON document when it is encoded as bare base64.
  const bytes = Uint8Array.from(["1234", "true", "1e10", "null"].flatMap((v) => [...fromBase64(v)]));
  const data = await entry(bytes);
  await writeCache(adapter, "slot", data, { chunkBytes: 8 });
  expect(store.writes).toHaveLength(5);
  expect(await readCache(adapter, "slot", 100)).toMatchObject(data);
  expect(parsed).not.toHaveBeenCalled();
});

it("keeps every chunk alive until after its pointer expires, however long the write takes", async () => {
  const data = await entry(Uint8Array.from({ length: 81 }, (_, i) => i));
  for (const ttlSeconds of [undefined, 60]) {
    const ttls = new Map<string, number>();
    const adapter = {
      get: async () => null,
      set: async (key: string, _value: Value, ttl = 0) => void ttls.set(key, ttl),
    };
    await writeCache(adapter, "slot", data, { chunkBytes: 20, ttlSeconds }, 2500);
    const { slot, ...chunks } = Object.fromEntries(ttls);
    expect(slot).toBe(ttlSeconds ?? 604800);
    expect(Object.keys(chunks).length).toBeGreaterThan(1);
    // The first chunk can be stored the whole write timeout earlier than the pointer.
    for (const ttl of Object.values(chunks)) expect(ttl).toBeGreaterThan(slot + 2.5);
  }
});

it("treats a pointer with a future fetchedAt as a miss until that time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const adapter = memory();
  const data = { ...(await entry(Uint8Array.of(1, 2, 3))), fetchedAt: Date.now() + 1 };
  await writeCache(adapter, "slot", data, {});
  expect(await readCache(adapter, "slot", 100)).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(await readCache(adapter, "slot", 100)).toMatchObject(data);
});

it("reports an unreadable pointer but treats a missing one as a miss", async () => {
  const read = (value: unknown) => readCache({ get: async () => value, set: async () => {} }, "k", 100);
  expect(await read(null)).toBeUndefined();
  expect(await read(undefined)).toBeUndefined();
  await expect(read({ digest: "x" })).rejects.toThrow("unsupported type (object)");
  await expect(read(5)).rejects.toThrow("unsupported type (number)");
  for (const value of ["", "other", "{}", "baf:", "baf:{", "baf:null", "baf:{}"])
    await expect(read(value), value).rejects.toThrow("Malformed cache pointer");
});
