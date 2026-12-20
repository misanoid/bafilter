import { normalizeDomain, ipv4, type AddressOptions } from "./domain.js";
export { normalizeDomain, type AddressOptions } from "./domain.js";
import { publicSuffixRules } from "../data/public-suffixes";

export interface Canonicalization {
  /** By default tags are ignored for Gmail, and for every domain when matching the blocklist. */
  plus?: boolean | readonly string[];
  gmailDots?: boolean;
}
const localAtom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
let suffixes: Set<string> | undefined;

export type ParsedEmail = { local: string; domain: string; email: string };

export function parseEmail(input: unknown, options: AddressOptions = {}): ParsedEmail | null {
  if (typeof input !== "string") return null;
  const value = input.trim();
  const at = value.indexOf("@");
  if (at < 1 || at > 64 || at !== value.lastIndexOf("@")) return null;
  const originalLocal = value.slice(0, at);
  if (!localAtom.test(originalLocal)) return null;
  const local = originalLocal.toLowerCase();
  const domain = normalizeDomain(value.slice(at + 1), options);
  return domain ? { local, domain, email: `${local}@${domain}` } : null;
}

function mailboxDomain(domain: string) {
  return domain === "googlemail.com" ? "gmail.com" : domain;
}

/**
 * Keys for comparing exact addresses. The first keeps the +tag and is the key of a configured
 * entry, so a tagged entry stays specific. A second key without the tag follows if tags are ignored.
 */
export function addressKeys(
  address: ParsedEmail,
  list: "allowlist" | "blocklist",
  options: Canonicalization = {},
): string[] {
  const domain = mailboxDomain(address.domain);
  // Elsewhere user+x can be another person's mailbox, so only blocking may ignore the tag.
  const plus = options.plus ?? (list === "blocklist" ? true : ["gmail.com"]);
  const ignoreTag =
    typeof plus === "boolean" ? plus : plus.some((value) => mailboxDomain(value) === domain);
  // A leading plus is part of the mailbox name.
  const at = address.local.indexOf("+");
  const end = at > 0 ? at : address.local.length;
  const tag = address.local.slice(end);
  let mailbox = address.local.slice(0, end);
  if (domain === "gmail.com" && options.gmailDots !== false) mailbox = mailbox.replaceAll(".", "");
  const key = `${mailbox}${tag}@${domain}`;
  return tag && ignoreTag ? [key, `${mailbox}@${domain}`] : [key];
}

/** Comparison key for duplicate detection. Keep the submitted address for delivery. */
export function canonicalizeEmail(input: unknown, options?: Canonicalization): string | null {
  const address = parseEmail(input);
  return address ? (addressKeys(address, "allowlist", options).at(-1) ?? null) : null;
}

export function domainCandidates(domain: string): string[] {
  if (!domain.includes(".") || domain.startsWith("[") || ipv4.test(domain)) return [domain];
  suffixes ??= new Set(publicSuffixRules.split("\n"));
  const labels = domain.split(".");
  let suffixLength = 1;
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    const length = labels.length - i;
    if (suffixes.has(`!${suffix}`)) {
      suffixLength = length - 1;
      break;
    }
    if (suffixes.has(suffix)) suffixLength = Math.max(suffixLength, length);
    if (i > 0 && suffixes.has(`*.${suffix}`)) suffixLength = Math.max(suffixLength, length + 1);
  }
  return Array.from({ length: Math.max(1, labels.length - suffixLength) }, (_, i) =>
    labels.slice(i).join("."),
  );
}
