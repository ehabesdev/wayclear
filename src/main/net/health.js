'use strict';

const { EventEmitter } = require('node:events');

const sitecheck = require('./sitecheck');
const netwatch = require('./netwatch');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');
const { mainSites } = require('../rules/services');

/**
 * Listedeki sitelerin durumunu güncel tutar: açılışta, altı saatte bir ve bir
 * site eklendiğinde ya da adresi değiştiğinde. Hangi sitenin neden açılmadığı
 * böylece kullanıcı sormadan görünür.
 */

const FIRST_DELAY_MS = 20_000;
const INTERVAL_MS = 6 * 60 * 60_000;
/** Bu kadar yeni bir sonuç varken arka planda yeniden bakılmaz. */
const FRESH_MS = 60 * 60_000;

class Health extends EventEmitter {
  constructor() {
    super();
    this.running = new Map();   // site kimliği → Promise
    this.timers = [];
    this.known = new Map();     // site kimliği → denetlenen adresler
  }

  start() {
    this.stop();
    this._remember();
    this.timers = [
      setTimeout(() => this.sweep(), FIRST_DELAY_MS),
      setInterval(() => this.sweep(), INTERVAL_MS),
    ];
    for (const timer of this.timers) timer.unref();
    store.on('changed', this._onChange);
  }

  stop() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    store.removeListener('changed', this._onChange);
  }

  /** Yeni ya da adresi değişmiş siteler hemen denetlenir, silinenler unutulur. */
  _onChange = () => {
    const { sites } = store.get();
    const ids = new Set(sites.map((site) => site.id));
    for (const id of this.known.keys()) if (!ids.has(id)) { this.known.delete(id); sitecheck.forget(id); }

    const changed = watched().filter((site) => this.known.get(site.id) !== addresses(site));
    this._remember();
    this._checkAll(changed);
  };

  _remember() {
    for (const site of store.get().sites) this.known.set(site.id, addresses(site));
  }

  sweep() {
    if (!store.get().checkSites || !netwatch.isOnline()) return Promise.resolve();
    return this._checkAll(watched().filter((site) => !(Date.now() - (sitecheck.last(site.id)?.at || 0) < FRESH_MS)));
  }

  async _checkAll(sites) {
    const queue = [...sites];
    const worker = async () => { while (queue.length) await this.check(queue.shift().id).catch(() => {}); };
    await Promise.all([worker(), worker()]);
  }

  /** @returns {Promise<object>} `sitecheck` sonucu */
  check(siteId) {
    const active = this.running.get(siteId);
    if (active) return active;
    const site = store.findSite(siteId);
    if (!site) return Promise.reject(new Error(say('This site is no longer in the list.', 'Bu site artık listede değil.')));

    const task = this._ask(site)
      .catch((err) => { log.error('sites', err); throw err; })
      .finally(() => { this.running.delete(siteId); this.emit('changed', siteId); });
    this.running.set(siteId, task);
    this.emit('changed', siteId);
    return task;
  }

  /** Taşınan sitenin yeni adresi kendiliğinden listeye alındıysa site bir kez de oradan denetlenir. */
  async _ask(site, again = true) {
    const before = addresses(site);
    const result = await sitecheck.check(site, { request: require('../proxy/outbound').request });
    sitecheck.remember(result);
    if (result.state !== 'moved') return result;
    require('../proxy/server').noteMove(site, result.finalHost);
    const now = store.findSite(site.id);
    return again && now && addresses(now) !== before ? this._ask(now, false) : result;
  }

  /** Arayüz için: site kimliği → { state, title, detail, at, ... }. */
  results() {
    const out = {};
    for (const [id, result] of Object.entries(sitecheck.lastAll())) {
      out[id] = { ...result, ...sitecheck.text(result), checking: this.running.has(id) };
    }
    for (const id of this.running.keys()) out[id] ??= { siteId: id, checking: true };
    return out;
  }
}

const addresses = (site) => [site.host, ...(site.aliases || [])].join(' ');
/** Hazır paketlerin yalnızca asıl adresi yoklanır; dosya sunucularının ana sayfası zaten yoktur. */
const watched = () => mainSites(store.get().sites).filter((site) => site.enabled);

module.exports = new Health();
