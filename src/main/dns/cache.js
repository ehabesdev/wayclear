'use strict';

/**
 * TTL'e saygılı DNS önbelleği.
 *
 * Kayıtların kendi TTL'i saklanır; okurken geçen süre düşülür, böylece
 * istemciye hep doğru "kalan ömür" verilir. Kapasite dolduğunda en eski
 * girişler atılır (ekleme sırası = Map'in doğal sırası).
 */
class DnsCache {
  constructor({ maxEntries = 8000, minTtl = 30, maxTtl = 86400 } = {}) {
    this.entries = new Map();
    this.maxEntries = maxEntries;
    this.minTtl = minTtl;
    this.maxTtl = maxTtl;
    this.hits = 0;
    this.misses = 0;
  }

  configure({ maxEntries, minTtl, maxTtl }) {
    if (Number.isFinite(maxEntries)) this.maxEntries = maxEntries;
    if (Number.isFinite(minTtl)) this.minTtl = minTtl;
    if (Number.isFinite(maxTtl)) this.maxTtl = maxTtl;
  }

  static key(name, type) {
    return `${String(name).toLowerCase()}|${type}`;
  }

  get(name, type) {
    const key = DnsCache.key(name, type);
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }

    const elapsed = Math.floor((Date.now() - entry.storedAt) / 1000);
    if (elapsed >= entry.ttl) {
      this.entries.delete(key);
      this.misses += 1;
      return null;
    }

    this.hits += 1;
    const remaining = entry.ttl - elapsed;

    // En sona taşı — sık kullanılan kayıt kapasite temizliğinde hayatta kalsın.
    this.entries.delete(key);
    this.entries.set(key, entry);

    return {
      rcode: entry.rcode,
      answers: entry.answers.map((record) => ({ ...record, ttl: remaining })),
      authorities: entry.authorities.map((record) => ({ ...record, ttl: remaining })),
      fromCache: true,
      remaining,
    };
  }

  set(name, type, packet) {
    const answers = packet.answers || [];
    const authorities = packet.authorities || [];

    // Yanıttaki en kısa TTL tüm girişi belirler; sınırlarla kırpılır.
    const ttls = [...answers, ...authorities].map((r) => r.ttl).filter((t) => Number.isFinite(t));
    let ttl = ttls.length ? Math.min(...ttls) : this.minTtl;
    ttl = Math.max(this.minTtl, Math.min(this.maxTtl, ttl));

    // Boş NXDOMAIN yanıtları kısa tutulur; alan adı yakında açılabilir.
    if (!answers.length) ttl = Math.min(ttl, 300);

    const key = DnsCache.key(name, type);
    this.entries.delete(key);
    this.entries.set(key, {
      rcode: packet.rcode || 'NOERROR',
      answers,
      authorities,
      ttl,
      storedAt: Date.now(),
    });

    this._evict();
  }

  _evict() {
    if (this.entries.size <= this.maxEntries) return;
    const excess = this.entries.size - this.maxEntries;
    let removed = 0;
    for (const key of this.entries.keys()) {
      this.entries.delete(key);
      if (++removed >= excess) break;
    }
  }

  /** Süresi dolmuş kayıtları temizler; periyodik olarak çağrılır. */
  sweep() {
    const now = Date.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if ((now - entry.storedAt) / 1000 >= entry.ttl) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total ? Math.round((this.hits / total) * 100) : 0,
    };
  }
}

module.exports = DnsCache;
