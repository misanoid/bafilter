export interface AddressOptions {
  allowIP?: boolean;
  allowLocalhost?: boolean;
}
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const ipv4 = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;

export function normalizeDomain(input: string, options: AddressOptions = {}): string | null {
  if (typeof input !== "string" || input.length > 1024) return null;
  let raw = input.toLowerCase().replace(/[。．｡]/g, ".");
  if (raw.endsWith(".")) raw = raw.slice(0, -1);
  if (!raw || /[\s\p{Cc}\\/@%?#]/u.test(raw)) return null;
  if (options.allowIP && raw.startsWith("[") && raw.endsWith("]")) {
    try {
      return new URL(`http://${raw}`).hostname;
    } catch {
      return null;
    }
  }
  if (raw.includes(":") || raw.includes("[") || raw.includes("]")) return null;
  if (ipv4.test(raw)) {
    return options.allowIP &&
      raw.split(".").every((part) => String(Number(part)) === part && Number(part) <= 255)
      ? raw
      : null;
  }
  // IDNA conversion is unnecessary for ordinary ASCII names; validate A-labels through URL.
  let ascii = raw;
  if (/[^\p{ASCII}]/u.test(raw) || /(?:^|\.)xn--/.test(raw)) {
    try {
      ascii = new URL(`http://${raw}`).hostname;
    } catch {
      return null;
    }
  }
  if (ascii.length > 253 || !ascii.split(".").every((part) => label.test(part))) return null;
  if (!ascii.includes(".")) return options.allowLocalhost && ascii === "localhost" ? ascii : null;
  // WHATWG also parses abbreviated, octal and hexadecimal IPv4 hosts.
  if (/(?:^|\.)(?:[0-9]+|0x[\da-f]*)$/i.test(ascii)) return null;
  return ascii;
}
