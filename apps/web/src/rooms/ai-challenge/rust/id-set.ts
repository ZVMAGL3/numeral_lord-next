// Each page holds a single offset, a variable-width bitmap or a full-page tag.
const FULL = 256;
const mask = Array.from({ length: FULL }, (_, i) => 1n << BigInt(i));
const all = (1n << 256n) - 1n;

export class IdSet {
  private pages = new Map<number, number | bigint>();
  size = 0;

  has(id: number): boolean {
    const page = this.pages.get(id >>> 8);
    const low = id & 255;
    return typeof page === "bigint" ? !!(page & mask[low]!) : page === FULL || page === low;
  }

  add(id: number): boolean {
    const key = id >>> 8, low = id & 255;
    const page = this.pages.get(key);
    if (page === undefined) {
      this.pages.set(key, low);
    } else if (typeof page === "number") {
      if (page === FULL || page === low) return false;
      this.pages.set(key, mask[page]! | mask[low]!);
    } else {
      const next = page | mask[low]!;
      if (next === page) return false;
      this.pages.set(key, next === all ? FULL : next);
    }
    this.size++;
    return true;
  }

  *[Symbol.iterator]() {
    for (const [key, page] of this.pages) {
      const base = key * 256;
      if (page === FULL) {
        for (let i = 0; i < 256; i++) yield base + i;
      } else if (typeof page === "number") {
        yield base + page;
      } else {
        let offset = base;
        for (let rest = page; rest; rest >>= 32n, offset += 32) {
          for (let bits = Number(rest & 0xffffffffn); bits; bits &= bits - 1)
            yield offset + 31 - Math.clz32(bits & -bits);
        }
      }
    }
  }
}
