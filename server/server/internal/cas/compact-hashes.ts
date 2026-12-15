/** Shared budget includes temporary hash-table growth, not just retained data. */
export class HashIndexBudget {
  private used = 0;
  private maximum: number;
  constructor(maximum: number) {
    this.maximum = maximum;
  }
  reserve(bytes: number) {
    if (bytes > this.maximum - this.used)
      throw new Error("CAS resource index exceeds its memory budget");
    this.used += bytes;
  }
  release(bytes: number) {
    this.used -= bytes;
  }
}

/** Exact 256-bit keys, insertion order, and no retained JavaScript hash strings.
 * Segments never move; only the small integer lookup table grows. */
export class CompactHashes {
  private table: Uint32Array;
  private segments: Buffer[] = [];
  private budget: HashIndexBudget;
  size = 0;
  constructor(budget: HashIndexBudget) {
    this.budget = budget;
    budget.reserve(64);
    this.table = new Uint32Array(16);
  }
  private bytes(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid CAS hash");
    return Buffer.from(hash, "hex");
  }
  private stored(index: number) {
    return this.segments[index >>> 10]!.subarray(
      (index & 1023) * 32,
      ((index & 1023) + 1) * 32,
    );
  }
  private slot(bytes: Buffer) {
    let slot = bytes.readUInt32LE(0) & (this.table.length - 1);
    while (
      this.table[slot] &&
      !this.stored(this.table[slot]! - 1).equals(bytes)
    )
      slot = (slot + 1) & (this.table.length - 1);
    return slot;
  }
  has(hash: string) {
    return this.table[this.slot(this.bytes(hash))] !== 0;
  }
  add(hash: string) {
    const bytes = this.bytes(hash);
    if (this.table[this.slot(bytes)]) return this;
    if ((this.size + 1) * 4 > this.table.length * 3) {
      const old = this.table;
      this.budget.reserve(old.byteLength * 2);
      this.table = new Uint32Array(old.length * 2);
      for (let i = 0; i < this.size; i++)
        this.table[this.slot(this.stored(i))] = i + 1;
      this.budget.release(old.byteLength);
    }
    if ((this.size & 1023) === 0) {
      this.budget.reserve(32768);
      this.segments.push(Buffer.alloc(32768));
    }
    bytes.copy(this.segments[this.size >>> 10]!, (this.size & 1023) * 32);
    this.table[this.slot(bytes)] = ++this.size;
    return this;
  }
  *[Symbol.iterator]() {
    for (let i = 0; i < this.size; i++) yield this.stored(i).toString("hex");
  }
}
