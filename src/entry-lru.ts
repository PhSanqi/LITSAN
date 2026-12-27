/** Bounded process cache. Eviction never cancels a promise held by a caller. */
export class EntryLru<V> extends Map<string, V> {
  constructor(private readonly limit: number) {
    super();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid cache limit");
  }
  override get(key: string): V | undefined {
    const value = super.get(key);
    if (value !== undefined) this.set(key, value);
    return value;
  }
  override set(key: string, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > this.limit) this.delete(this.keys().next().value!);
    return this;
  }
  deleteIfSame(key: string, value: V) {
    if (super.get(key) === value) this.delete(key);
  }
}
