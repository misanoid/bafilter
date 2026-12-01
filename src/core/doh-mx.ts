import { LruMap } from "./lru";

export interface MxOptions {
  resolvers?: readonly string[];
  timeoutMs?: number;
  acceptImplicitMx?: boolean;
  failureMode?: "allow" | "block";
  cache?: { maxEntries?: number; positiveTtlMs?: number; negativeTtlMs?: number };
}
type RecordType = "MX" | "A" | "AAAA";
type Result = "present" | "absent" | "null-mx" | "nxdomain";
const types = { A: 1, AAAA: 28, MX: 15 } as const;
type CachedResult = { result: Result; until: number };
type Answer = { name: string; type: number; data: string; TTL?: number };
function dnsName(name: string) {
  return name.toLowerCase().replace(/\.$/, "");
}

function interpret(
  packet: { Status?: number; TC?: boolean; Answer?: Answer[] },
  domain: string,
  type: RecordType,
) {
  if (packet.TC || (packet.Status !== 0 && packet.Status !== 3)) throw new Error("DNS query failed");
  if (packet.Status === 3) return { result: "nxdomain" as Result };
  const rows = packet.Answer ?? [];
  let owner = domain;
  let ttl = Infinity;
  const seen = new Set<string>();
  while (!seen.has(owner)) {
    seen.add(owner);
    const records = rows.filter((row) => dnsName(row.name) === owner);
    const data = records.filter((row) => row.type === types[type]);
    if (data.length) {
      const valid = type === "MX" ? data.filter((row) => /^\d+\s+[^\s]+$/.test(row.data)) : data;
      if (!valid.length) throw new Error("Invalid DNS records");
      const nullMx = type === "MX" && valid.every((row) => /^0\s+\.$/.test(row.data));
      return {
        result: (nullMx ? "null-mx" : "present") as Result,
        ttl: Math.min(ttl, ...valid.map((row) => row.TTL ?? Infinity)),
      };
    }
    const alias = records.find((row) => row.type === 5);
    if (!alias) return { result: "absent" as Result };
    owner = dnsName(alias.data);
    ttl = Math.min(ttl, alias.TTL ?? Infinity);
  }
  throw new Error("DNS alias cycle");
}

// Raw DNS results outlive a plugin instance created for a single request.
const caches = new LruMap<LruMap<CachedResult>>(32);

export function createMxChecker(
  options: MxOptions = {},
  fetcher: typeof fetch = (...args) => globalThis.fetch(...args),
  scope = "bafilter",
) {
  const resolvers = options.resolvers ?? [
    "https://cloudflare-dns.com/dns-query",
    "https://dns.google/resolve",
  ];
  const max = options.cache?.maxEntries ?? 5000;
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError("Invalid MX cache capacity");
  const positiveTtl = options.cache?.positiveTtlMs ?? 21600000;
  const negativeTtl = options.cache?.negativeTtlMs ?? 600000;
  const cacheKey = JSON.stringify([scope, resolvers, max, positiveTtl, negativeTtl]);
  async function query(domain: string, type: RecordType, deadline: number): Promise<Result | "error"> {
    const key = `${type}:${domain}`;
    const cache = max ? caches.getOrCreate(cacheKey, () => new LruMap<CachedResult>(max)) : undefined;
    const hit = cache?.get(key);
    if (hit && hit.until > Date.now()) return hit.result;
    for (const [index, resolver] of resolvers.entries()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const url = new URL(resolver);
        url.searchParams.set("name", domain);
        url.searchParams.set("type", type);
        const signal = AbortSignal.timeout(Math.ceil(remaining / (resolvers.length - index)));
        const response = await fetcher(url, { headers: { accept: "application/dns-json" }, signal });
        if (!response.ok) {
          await response.body?.cancel();
          continue;
        }
        const { result, ttl } = interpret(await response.json(), domain, type);
        const localTtl = result === "present" ? positiveTtl : negativeTtl;
        const duration = Math.min((ttl ?? Infinity) * 1000, localTtl);
        if (duration > 0) cache?.set(key, { result, until: Date.now() + duration });
        return result;
      } catch {
        /* Try the next resolver within the same deadline. */
      }
    }
    return "error";
  }
  return async (domain: string): Promise<boolean> => {
    const deadline = Date.now() + (options.timeoutMs ?? 1500);
    const mx = await query(domain, "MX", deadline);
    if (mx === "present") return true;
    const failOpen = options.failureMode !== "block";
    if (mx === "error") return failOpen;
    if (mx !== "absent" || options.acceptImplicitMx === false) return false;
    const addresses = await Promise.all([
      query(domain, "A", deadline),
      query(domain, "AAAA", deadline),
    ]);
    return addresses.includes("present") || (failOpen && addresses.includes("error"));
  };
}
