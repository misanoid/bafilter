import { freeProviders } from "../data/free-providers";
import { trustedProviders } from "../data/trusted-providers";
import { createMxChecker, type MxOptions } from "./doh-mx";
import type { EmailFilterErrorCode } from "./errors";
import {
  addressKeys,
  domainCandidates,
  normalizeDomain,
  parseEmail,
  type AddressOptions,
  type Canonicalization,
  type ParsedEmail,
} from "./normalize";
import { createFilterStore, type StoreOptions, type Source } from "./store";

export type Intent = "signup" | "signin-or-signup" | "change-email" | "invite" | "custom";
export interface CheckContext {
  path?: string;
  intent?: Intent;
  mx?: boolean;
}
type Stage =
  | "syntax"
  | "plus"
  | "localPart"
  | "allowlist"
  | "blocklist"
  | "tld"
  | "free"
  | "trusted"
  | "disposable"
  | "mx"
  | "custom"
  | "unavailable"
  | "default";
export type Verdict = {
  email: string;
  domain: string;
  source: Stage;
  matchedDomain?: string;
  filterVersion?: string;
  filterSource?: string;
  path?: string;
  intent?: Intent;
} & ({ allowed: true; code?: undefined } | { allowed: false; code: EmailFilterErrorCode });
export interface EngineOptions extends StoreOptions, AddressOptions {
  failureMode?: "allow" | "block";
  allowlist?: readonly string[];
  allowlistMode?: "override" | "require";
  blocklist?: readonly string[];
  blockedTlds?: readonly string[];
  allowedTlds?: readonly string[];
  canonicalize?: Canonicalization;
  rejectPlusAddressing?: boolean;
  localPart?: { alphanumericOnly?: boolean };
  trustedProviders?: boolean | readonly string[] | { extend: readonly string[] };
  blockFreeProviders?:
    | boolean
    | { source?: Source; extend?: readonly string[]; exclude?: readonly string[] };
  mx?: boolean | MxOptions;
  customCheck?: (input: {
    email: string;
    domain: string;
    path?: string;
    intent?: Intent;
  }) => boolean | Promise<boolean>;
}
function checkedDomain(value: string, options?: AddressOptions) {
  const domain = normalizeDomain(value.trim(), options);
  if (!domain) throw new TypeError(`Invalid domain in email filter configuration: ${value}`);
  return domain;
}
function addressRules(
  list: "allowlist" | "blocklist",
  options: EngineOptions,
  canonical: Canonicalization,
) {
  const emails = new Set<string>();
  const domains = new Set<string>();
  for (const value of options[list] ?? []) {
    if (value.includes("@")) {
      const parsed = parseEmail(value, options);
      if (!parsed) throw new TypeError("Invalid address in email filter configuration");
      emails.add(addressKeys(parsed, list, canonical)[0]);
    } else domains.add(checkedDomain(value, options));
  }
  return (email: ParsedEmail, candidates: string[]) => {
    const exact = addressKeys(email, list, canonical).some((key) => emails.has(key));
    return { exact, domain: exact ? email.domain : candidates.find((name) => domains.has(name)) };
  };
}
function tldRules(entries: readonly string[]) {
  return new Set(
    entries.map((value) => {
      const label = checkedDomain(`probe.${value.replace(/^\./, "")}`).slice(6);
      if (label.includes(".")) throw new TypeError(`Expected a single top-level domain: ${value}`);
      return label;
    }),
  );
}

const defaultTrusted = new Set(trustedProviders);
const defaultFree = new Set(freeProviders);
function selectTrusted(config: EngineOptions["trustedProviders"]): ReadonlySet<string> {
  if (config === undefined || config === true) return defaultTrusted;
  if (config === false) return new Set();
  if ("extend" in config)
    return new Set([...defaultTrusted, ...config.extend.map((value) => checkedDomain(value))]);
  return new Set(config.map((value) => checkedDomain(value)));
}

export function createEmailFilter(options: EngineOptions = {}) {
  const allowlistMode = options.allowlistMode === undefined ? "override" : options.allowlistMode;
  if (allowlistMode !== "override" && allowlistMode !== "require")
    throw new TypeError('allowlistMode must be "override" or "require"');
  const store = createFilterStore(options);
  const canonical = { ...options.canonicalize };
  if (Array.isArray(canonical.plus))
    canonical.plus = canonical.plus.map((value) => checkedDomain(value));
  const allow = addressRules("allowlist", options, canonical);
  const block = addressRules("blocklist", options, canonical);
  const deniedTlds = tldRules(options.blockedTlds ?? []);
  const allowedTlds = options.allowedTlds && tldRules(options.allowedTlds);
  const trusted = selectTrusted(options.trustedProviders);
  const freeConfig = typeof options.blockFreeProviders === "object" ? options.blockFreeProviders : {};
  const free = freeConfig.extend?.length
    ? new Set([...defaultFree, ...freeConfig.extend.map((value) => checkedDomain(value))])
    : defaultFree;
  const excluded = new Set((freeConfig.exclude ?? []).map((value) => checkedDomain(value)));
  const freeStore = freeConfig.source
    ? createFilterStore({ ...options, sources: freeConfig.source })
    : undefined;
  const mx = createMxChecker(
    typeof options.mx === "object" ? options.mx : {},
    options.fetch,
    options.cache?.keyPrefix,
  );
  const stores = freeStore ? [store, freeStore] : [store];

  async function evaluate(
    input: unknown,
    context: CheckContext,
    trace?: { step: Stage; result: string }[],
  ): Promise<Verdict> {
    const parsed = parseEmail(input, options);
    const base = {
      email: parsed?.email ?? (typeof input === "string" ? input : ""),
      domain: parsed?.domain ?? "",
      path: context.path,
      intent: context.intent,
    };
    const deny = (
      source: Stage,
      code: EmailFilterErrorCode,
      details: Partial<Pick<Verdict, "matchedDomain" | "filterVersion" | "filterSource">> = {},
    ): Verdict => {
      trace?.push({ step: source, result: "deny" });
      return { ...base, ...details, source, allowed: false, code };
    };
    const pass = (source: Stage, matchedDomain?: string): Verdict => {
      trace?.push({ step: source, result: "allow" });
      return { ...base, allowed: true, source, matchedDomain };
    };
    if (!parsed) return deny("syntax", "INVALID_EMAIL_FORMAT");
    trace?.push({ step: "syntax", result: "valid" });
    if (options.rejectPlusAddressing && parsed.local.includes("+"))
      return deny("plus", "PLUS_ADDRESSING_NOT_ALLOWED");
    trace?.push({ step: "plus", result: options.rejectPlusAddressing ? "pass" : "disabled" });
    if (options.localPart?.alphanumericOnly) {
      if (!/^[a-z0-9]+$/.test(parsed.local)) return deny("localPart", "EMAIL_LOCAL_PART_NOT_ALLOWED");
      trace?.push({ step: "localPart", result: "pass" });
    }
    const candidates = domainCandidates(parsed.domain);
    const allowed = allow(parsed, candidates);
    const blocked = block(parsed, candidates);
    if (allowlistMode === "require" && !allowed.domain)
      return deny("allowlist", "EMAIL_NOT_ALLOWLISTED");
    // A blocked address takes precedence over its allowed domain.
    if (allowlistMode === "override" && allowed.domain && (allowed.exact || !blocked.exact))
      return pass("allowlist", allowed.domain);
    trace?.push({ step: "allowlist", result: allowed.domain ? "match" : "miss" });
    if (blocked.domain) return deny("blocklist", "BLOCKED_EMAIL", { matchedDomain: blocked.domain });
    trace?.push({ step: "blocklist", result: "miss" });
    const tld = parsed.domain.split(".").at(-1) as string;
    if (deniedTlds.has(tld) || (allowedTlds && !allowedTlds.has(tld)))
      return deny("tld", "BLOCKED_TLD", { matchedDomain: tld });
    trace?.push({ step: "tld", result: "pass" });
    if (options.blockFreeProviders && !excluded.has(parsed.domain)) {
      if (free.has(parsed.domain))
        return deny("free", "FREE_EMAIL_NOT_ALLOWED", { matchedDomain: parsed.domain });
      if (freeStore) {
        const extra = await freeStore.lookup([parsed.domain]);
        if (extra.matchedDomain)
          return deny("free", "FREE_EMAIL_NOT_ALLOWED", {
            matchedDomain: extra.matchedDomain,
            filterVersion: extra.filterVersion,
            filterSource: extra.source,
          });
        if (extra.unavailable && options.failureMode === "block")
          return deny("unavailable", "FILTER_UNAVAILABLE");
      }
    }
    trace?.push({ step: "free", result: options.blockFreeProviders ? "pass" : "disabled" });
    if (trusted.has(parsed.domain)) {
      trace?.push({ step: "trusted", result: "match" });
    } else {
      trace?.push({ step: "trusted", result: "miss" });
      const hit = await store.lookup(candidates);
      if (hit.matchedDomain)
        return deny("disposable", "DISPOSABLE_EMAIL", {
          matchedDomain: hit.matchedDomain,
          filterSource: hit.source,
          filterVersion: hit.filterVersion,
        });
      if (hit.unavailable && options.failureMode === "block")
        return deny("unavailable", "FILTER_UNAVAILABLE");
      trace?.push({ step: "disposable", result: hit.unavailable ? "unavailable" : "miss" });
    }
    const checkMx = context.mx ?? !!options.mx;
    if (checkMx && !(await mx(parsed.domain))) return deny("mx", "NO_MX_RECORD");
    trace?.push({ step: "mx", result: checkMx ? "pass" : "disabled" });
    if (options.customCheck && !(await options.customCheck(base)))
      return deny("custom", "CUSTOM_BLOCKED");
    trace?.push({ step: "custom", result: options.customCheck ? "pass" : "disabled" });
    return pass("default");
  }
  return {
    check: (email: unknown, context: CheckContext = {}) => evaluate(email, context),
    async explain(email: unknown, context: CheckContext = {}) {
      const steps: { step: Stage; result: string }[] = [];
      const verdict = await evaluate(email, context, steps);
      return { ...verdict, steps };
    },
    async warmup() {
      await Promise.all(stores.map((s) => s.warmup()));
    },
    async refresh() {
      await Promise.all(stores.map((s) => s.refresh()));
    },
    getStats: () => stores.flatMap((s) => s.getStats()),
    bindSecondaryStorage(storage: Parameters<typeof store.bindSecondaryStorage>[0]) {
      for (const s of stores) s.bindSecondaryStorage(storage);
    },
  };
}
export type EmailFilterEngine = ReturnType<typeof createEmailFilter>;
