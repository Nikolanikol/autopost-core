/** Маленький in-memory кэш с TTL. Кэширует промисы (одновременные запросы делят один вызов), ошибки не запоминает. */
export class TtlCache<V> {
  private items = new Map<string, { at: number; value: Promise<V> }>();
  constructor(private ttlMs: number, private now: () => number = Date.now) {}

  get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.items.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
    const value = load();
    const entry = { at: this.now(), value };
    this.items.set(key, entry);
    value.catch(() => {
      if (this.items.get(key) === entry) this.items.delete(key);
    });
    return value;
  }

  /** Сбрасывает все ключи, начинающиеся с prefix. */
  invalidate(prefix: string) {
    for (const key of [...this.items.keys()]) if (key.startsWith(prefix)) this.items.delete(key);
  }
}
