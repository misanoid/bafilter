import {
  addBloom,
  type BloomData,
  checkRate,
  EXACT_LIMIT,
  encodeArtifact,
  hasBloom,
  newBloom,
} from "../artifact.js";
import { domainCandidates, normalizeDomain } from "./normalize.js";

export interface BuildOptions {
  falsePositiveRate?: number;
  maxDomains?: number;
  builtAt?: number;
  source?: string;
  auditDomains?: Iterable<string>;
}

function domainLimit(options: BuildOptions) {
  const limit = options.maxDomains ?? 1_000_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 0xffffffff)
    throw new RangeError("Invalid maxDomains");
  return limit;
}

function prepare(names: ReadonlySet<string>, options: BuildOptions) {
  const p = options.falsePositiveRate ?? 1e-9;
  checkRate(p);
  if (!names.size) throw new RangeError("Empty domain list");
  const builtAt = options.builtAt ?? Date.now(),
    source = options.source ?? "";
  if (names.size <= EXACT_LIMIT) {
    return encodeArtifact({ kind: "exact", names: new Set(names), count: names.size, source, builtAt });
  }
  return newBloom(names.size, p, source, builtAt);
}

function finish(data: BloomData, names: ReadonlySet<string>, options: BuildOptions, limit: number) {
  for (const raw of options.auditDomains ?? []) {
    const domain = normalizeDomain(raw);
    if (!domain) continue;
    for (const candidate of domainCandidates(domain)) {
      if (!names.has(candidate) && hasBloom(data, candidate)) {
        data.exceptions.add(candidate);
        if (data.exceptions.size > limit) throw new RangeError("Exception count exceeds maxDomains");
      }
    }
  }
  return encodeArtifact(data);
}

export function buildFilter(domains: Iterable<string>, options: BuildOptions = {}): Uint8Array {
  const limit = domainLimit(options);
  const names = new Set<string>();
  for (const value of domains) {
    const domain = normalizeDomain(value);
    if (!domain) throw new TypeError("Invalid domain in filter input");
    names.add(domain);
    if (names.size > limit) throw new RangeError("Domain count exceeds maxDomains");
  }
  const data = prepare(names, options);
  if (data instanceof Uint8Array) return data;
  for (const domain of names) addBloom(data, domain);
  return finish(data, names, options, limit);
}

export async function buildNormalizedFilterInBatches(
  names: ReadonlySet<string>,
  options: BuildOptions = {},
): Promise<Uint8Array> {
  const limit = domainLimit(options);
  if (names.size > limit) throw new RangeError("Domain count exceeds maxDomains");
  const data = prepare(names, options);
  if (data instanceof Uint8Array) return data;
  for (const domain of names) {
    addBloom(data, domain);
    if (data.count % 20_000 === 0 && data.count < names.size) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  return finish(data, names, options, limit);
}
