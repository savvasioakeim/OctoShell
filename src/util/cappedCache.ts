// Pure: a Map that keeps at most `cap` entries and drops the one used least
// recently. A Map iterates in insertion order, so a hit is re-inserted to move
// it to the back and the first key is always the oldest.

export class CappedCache<V> {
  private readonly map = new Map<string, V>();
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}
