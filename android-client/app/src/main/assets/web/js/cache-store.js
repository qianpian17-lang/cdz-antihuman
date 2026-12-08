const STORAGE_PREFIX = 'dsh_mobile_cache_v1:';

export class CacheStore {
  constructor({ ttlMs = 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.mem = new Map();
  }

  save(key, data) {
    const entry = { data, syncedAt: Date.now() };
    this.mem.set(key, entry);
    try {
      localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(entry));
    } catch {
      // ignore quota errors
    }
    return entry;
  }

  load(key) {
    if (this.mem.has(key)) {
      return this.mem.get(key);
    }
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      this.mem.set(key, entry);
      return entry;
    } catch {
      return null;
    }
  }

  isStale(key, now = Date.now()) {
    const entry = this.load(key);
    if (!entry) return false;
    return now - entry.syncedAt > this.ttlMs;
  }

  getSyncAgeSec(key) {
    const entry = this.load(key);
    if (!entry) return null;
    return Math.max(0, Math.round((Date.now() - entry.syncedAt) / 1000));
  }
}
