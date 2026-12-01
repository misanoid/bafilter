import {
  type ArtifactLimits,
  addBloom,
  type BloomData,
  encodeArtifact,
  hasBloom,
  metadata,
  newBloom,
  readArtifact,
} from "../artifact.js";

/** Keys for this primitive are canonical ASCII domain names. Count tracks calls to add(). */
export class BloomFilter {
  private data: BloomData;
  private borrowedWords = false;

  constructor(capacity: number, falsePositiveRate = 1e-9) {
    this.data = newBloom(capacity, falsePositiveRate, "", Date.now());
  }

  add(domain: string) {
    if (this.borrowedWords) {
      this.data.words = this.data.words.slice();
      this.borrowedWords = false;
    }
    addBloom(this.data, domain);
  }
  has(domain: string) {
    return hasBloom(this.data, domain);
  }
  getStats() {
    return metadata(this.data);
  }
  serialize() {
    return encodeArtifact(this.data);
  }

  toBase64() {
    const bytes = this.serialize();
    let text = "";
    for (let i = 0; i < bytes.length; i += 8192)
      text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }

  static deserialize(bytes: Uint8Array, limits?: ArtifactLimits) {
    const data = readArtifact(bytes, { minDomains: 0, ...limits });
    if (data.kind !== "bloom") throw new TypeError("Expected a Bloom artifact");
    const filter = new BloomFilter(1);
    filter.data = data;
    filter.borrowedWords = data.words.buffer === bytes.buffer;
    return filter;
  }

  static fromBase64(value: string, limits?: ArtifactLimits) {
    if (value.length > 4 * Math.ceil((limits?.maxBytes ?? 32 * 1024 * 1024) / 3))
      throw new RangeError("Bloom artifact exceeds maxBytes");
    return BloomFilter.deserialize(
      Uint8Array.from(atob(value), (char) => char.charCodeAt(0)),
      limits,
    );
  }
}
