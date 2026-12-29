'use strict';

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');
const log = require('./logger');

/**
 * Ayar dosyası dışında kalan veriler: günlük sayaçlar, ağın durumu, sertifika
 * parmak izleri. Ayar dosyasının her değişikliği kuralları yeniden kurar ve
 * arayüze gider; sık değişen veri oraya yazılamaz. Değişiklikler birleştirilip
 * geçici dosya üzerinden yazılır, yarım kalmış dosya oluşmaz.
 */

const DEFAULT_FLUSH_MS = 5000;

/** Açılan tüm depolar — kapanışta topluca boşaltmak için. */
const registry = new Set();

class SideStore {
  /**
   * @param {string} name dosya adı (uzantısız)
   * @param {object} defaults dosya yoksa kullanılacak gövde
   * @param {{flushMs?: number}} options
   */
  constructor(name, defaults = {}, options = {}) {
    this.name = name;
    this.defaults = defaults;
    this.flushMs = options.flushMs || DEFAULT_FLUSH_MS;
    this.data = null;
    this.timer = null;
    this.dirty = false;
    registry.add(this);
  }

  file() {
    return path.join(paths.ensureDir(path.join(paths.root(), 'state')), `${this.name}.json`);
  }

  /** İlk erişimde diskten okur; sonra bellekten döner. */
  get() {
    if (this.data) return this.data;

    try {
      const file = this.file();
      if (fs.existsSync(file)) {
        this.data = { ...structuredClone(this.defaults), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      } else {
        this.data = structuredClone(this.defaults);
      }
    } catch (err) {
      // Bozuk bir yan dosya uygulamayı durdurmamalı — bu veri kritik değil.
      log.warn('state', `"${this.name}" could not be read, starting empty: ${err.message}`);
      this.data = structuredClone(this.defaults);
    }

    return this.data;
  }

  /** Gövdeyi değiştirir ve geciktirilmiş yazımı planlar. */
  update(mutator) {
    const data = this.get();
    const result = mutator(data);
    this.touch();
    return result === undefined ? data : result;
  }

  /** Veriyi elle değiştirdiysen yazımı planlamak için. */
  touch() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.flushMs);
    this.timer.unref?.();
  }

  flush() {
    if (!this.dirty || !this.data) return;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const file = this.file();
    const temp = `${file}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(temp, file);
      this.dirty = false;
    } catch (err) {
      log.error('state', `"${this.name}" could not be written: ${err.message}`);
    }
  }

  clear() {
    this.data = structuredClone(this.defaults);
    this.dirty = true;
    this.flush();
  }
}

/** Uygulama kapanırken bekleyen tüm yazımları diske indirir. */
function flushAll() {
  for (const store of registry) {
    try { store.flush(); } catch { /* kapanışı engellememeli */ }
  }
}

module.exports = { SideStore, flushAll };
