// MurmurHash3_x86_128 (Austin Appleby) and xoshiro128** 1.1 (Blackman & Vigna).
// Both reference algorithms are public domain. Input is canonical ASCII.
type State = [number, number, number, number];

function rotl(x: number, n: number) {
  return (x << n) | (x >>> (32 - n));
}

function word(s: string, i: number) {
  // Missing tail bytes convert to zero in the bitwise operations.
  return (
    s.charCodeAt(i) |
    (s.charCodeAt(i + 1) << 8) |
    (s.charCodeAt(i + 2) << 16) |
    (s.charCodeAt(i + 3) << 24)
  );
}

function mix(x: number, a: number, n: number, b: number) {
  return Math.imul(rotl(Math.imul(x, a), n), b);
}

function fmix(x: number) {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return x ^ (x >>> 16);
}

const c1 = 0x239b961b,
  c2 = 0xab0e9789,
  c3 = 0x38b34ae5,
  c4 = 0xa1e38b93;

export function hash128(input: string): State {
  let h1 = 0,
    h2 = 0,
    h3 = 0,
    h4 = 0;
  let i = 0;
  for (; i + 16 <= input.length; i += 16) {
    h1 ^= mix(word(input, i), c1, 15, c2);
    h1 = (Math.imul(rotl(h1, 19) + h2, 5) + 0x561ccd1b) | 0;
    h2 ^= mix(word(input, i + 4), c2, 16, c3);
    h2 = (Math.imul(rotl(h2, 17) + h3, 5) + 0x0bcaa747) | 0;
    h3 ^= mix(word(input, i + 8), c3, 17, c4);
    h3 = (Math.imul(rotl(h3, 15) + h4, 5) + 0x96cd1c35) | 0;
    h4 ^= mix(word(input, i + 12), c4, 18, c1);
    h4 = (Math.imul(rotl(h4, 13) + h1, 5) + 0x32ac3b17) | 0;
  }
  if (i < input.length) h1 ^= mix(word(input, i), c1, 15, c2);
  if (i + 4 < input.length) h2 ^= mix(word(input, i + 4), c2, 16, c3);
  if (i + 8 < input.length) h3 ^= mix(word(input, i + 8), c3, 17, c4);
  if (i + 12 < input.length) h4 ^= mix(word(input, i + 12), c4, 18, c1);
  h1 ^= input.length;
  h2 ^= input.length;
  h3 ^= input.length;
  h4 ^= input.length;
  h1 = (h1 + h2 + h3 + h4) | 0;
  h2 = fmix(h2 + h1);
  h3 = fmix(h3 + h1);
  h4 = fmix(h4 + h1);
  h1 = (fmix(h1) + h2 + h3 + h4) >>> 0;
  return [h1, (h2 + h1) >>> 0, (h3 + h1) >>> 0, (h4 + h1) >>> 0];
}

export function positions(domain: string, m: number, k: number, visit: (position: number) => boolean) {
  let [a, b, c, d] = hash128(domain);
  if (!(a | b | c | d)) a = 1;
  const limit = Math.floor(0x100000000 / m) * m;
  for (let accepted = 0; accepted < k; ) {
    const r = Math.imul(rotl(Math.imul(b, 5), 7), 9) >>> 0;
    const t = b << 9;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = rotl(d, 11);
    if (r < limit) {
      if (!visit(r % m)) return false;
      accepted++;
    }
  }
  return true;
}
