package com.dsh.monitor.data;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Bounded LRU + TTL memory cache paired with SQLite persistence.
 */
public class MemoryCache<V> {
    private static class CacheItem<V> {
        final V value;
        final long expiresAt;

        CacheItem(V value, long expiresAt) {
            this.value = value;
            this.expiresAt = expiresAt;
        }
    }

    private final int maxEntries;
    private final long ttlMs;
    private final LinkedHashMap<String, CacheItem<V>> map;

    public MemoryCache(int maxEntries, long ttlMs) {
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.map = new LinkedHashMap<String, CacheItem<V>>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, CacheItem<V>> eldest) {
                return size() > MemoryCache.this.maxEntries;
            }
        };
    }

    public synchronized void put(String key, V value) {
        map.put(key, new CacheItem<>(value, System.currentTimeMillis() + ttlMs));
    }

    public synchronized V get(String key) {
        CacheItem<V> e = map.get(key);
        if (e == null) return null;
        if (e.expiresAt <= System.currentTimeMillis()) {
            map.remove(key);
            return null;
        }
        return e.value;
    }

    public synchronized void invalidate(String key) {
        map.remove(key);
    }

    public synchronized void clear() {
        map.clear();
    }
}
