'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { FiltersEngine } = require('@ghostery/adblocker');

const blocker = require('./blocker');
const netwatch = require('../net/netwatch');
const paths = require('../core/paths');
const store = require('../core/store');
const { say } = require('../core/language');
const { SideStore } = require('../core/sidestore');
const log = require('../core/logger');

/**
 * Reklam listeleri: indirme, güncel tutma ve motora verme.
 *
 * Listelerin ham metni diskte durur; hangi listenin açık olduğu ayarlarda,
 * ne zaman indirildiği ayrı bir durum dosyasındadır. Bir listeyi açıp kapatmak
 * bu yüzden hiçbir şey indirmez, yalnızca yeniden derler.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_MS = 15 * 60 * 1000;
const RETRY_BASE_MS = 15 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const RESOURCES_MS = 7 * DAY_MS;
const MAX_LIST_BYTES = 24 * 1024 * 1024;
const MAX_INCLUDES = 30;
const INCLUDE_DEPTH = 2;
const PARALLEL = 3;
/** Bu kadar üst üste hatadan sonra liste "sorunlu" görünür. */
const UNHEALTHY_AFTER = 2;

const ublock = (file) => ({
  url: `https://ublockorigin.github.io/uAssetsCDN/filters/${file}`,
  mirrors: [
    `https://ublockorigin.pages.dev/filters/${file}`,
    `https://cdn.jsdelivr.net/gh/uBlockOrigin/uAssetsCDN@main/filters/${file}`,
  ],
});

const DEFAULT_LISTS = [
  {
    id: 'ublock-filters',
    name: 'uBlock filters',
    description: { tr: 'Reklamlar ve sayfaya gömülü reklam betikleri için ana liste.', en: 'Main list for ads and ad scripts built into pages.' },
    ...ublock('filters.min.txt'),
    enabled: true,
  },
  {
    id: 'ublock-badware',
    name: 'uBlock filters – Badware risks',
    description: { tr: 'Sahte indirme düğmeleri ve aldatıcı siteler.', en: 'Fake download buttons and deceptive sites.' },
    ...ublock('badware.min.txt'),
    enabled: true,
  },
  {
    id: 'ublock-privacy',
    name: 'uBlock filters – Privacy',
    description: { tr: 'İzleme betikleri.', en: 'Tracking scripts.' },
    ...ublock('privacy.min.txt'),
    enabled: true,
  },
  {
    id: 'ublock-unbreak',
    name: 'uBlock filters – Unbreak',
    description: { tr: 'Öteki listelerin bozduğu siteleri onarır.', en: 'Repairs sites that other lists break.' },
    ...ublock('unbreak.min.txt'),
    enabled: true,
  },
  {
    id: 'ublock-quick-fixes',
    name: 'uBlock filters – Quick fixes',
    description: { tr: 'Sık değişen sitelerdeki reklamlar için günlük eklemeler.', en: 'Daily additions for sites that change often.' },
    ...ublock('quick-fixes.min.txt'),
    enabled: true,
  },
  {
    id: 'easylist',
    name: 'EasyList',
    description: { tr: 'En yaygın uluslararası reklam listesi.', en: 'The most widely used international ad list.' },
    url: 'https://ublockorigin.github.io/uAssets/thirdparties/easylist.txt',
    mirrors: ['https://easylist.to/easylist/easylist.txt'],
    enabled: true,
  },
  {
    id: 'easyprivacy',
    name: 'EasyPrivacy',
    description: { tr: 'İzleyiciler ve ölçüm hizmetleri.', en: 'Trackers and analytics services.' },
    url: 'https://ublockorigin.github.io/uAssets/thirdparties/easyprivacy.txt',
    mirrors: ['https://easylist.to/easylist/easyprivacy.txt'],
    enabled: true,
  },
  {
    id: 'adguard-turkish',
    name: 'AdGuard Turkish',
    description: { tr: 'Türkçe sitelere özel reklam kuralları.', en: 'Ad rules for Turkish sites.' },
    url: 'https://filters.adtidy.org/extension/ublock/filters/13.txt',
    enabled: true,
  },
  {
    id: 'peter-lowe',
    name: 'Peter Lowe’s Ad and tracking server list',
    description: { tr: 'Reklam ve izleme sunucularının adları.', en: 'Names of ad and tracking servers.' },
    url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
    enabled: true,
  },
  {
    id: 'adguard-popups',
    name: 'AdGuard Popups',
    description: { tr: 'Bülten ve abonelik gibi sayfa içi kutuları gizler; açılır pencerelerle ilgisi yoktur.', en: 'Hides in-page boxes such as newsletter prompts; not about pop-up windows.' },
    url: 'https://filters.adtidy.org/extension/ublock/filters/19.txt',
    enabled: false,
  },
  {
    id: 'easylist-cookies',
    name: 'EasyList Cookie',
    description: { tr: 'Çerez bildirimlerini gizler.', en: 'Hides cookie notices.' },
    url: 'https://ublockorigin.github.io/uAssets/thirdparties/easylist-cookies.txt',
    enabled: false,
  },
];

/** Betik ve zararsız yedek dosyaları; listelerdeki bazı kurallar bunlara başvurur. */
const RESOURCES = [
  'https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets/ublock-origin/resources.json',
  'https://cdn.jsdelivr.net/gh/ghostery/adblocker@master/packages/adblocker/assets/ublock-origin/resources.json',
];

const state = new SideStore('lists', { lists: {}, resources: {} });

class FilterLists extends EventEmitter {
  constructor() {
    super();
    this.running = null;
    this.queued = null;
    this.timer = null;
    this.updating = new Set();
  }

  /**
   * Geçerli liste tanımları. Adres ve açıklama programdan gelir; ayarlarda
   * yalnızca açık/kapalı seçimi ve kullanıcının eklediği listeler durur.
   */
  definitions() {
    const stored = Array.isArray(store.get().filterLists) ? store.get().filterLists : [];
    const byId = new Map(stored.map((item) => [item.id, item]));
    // Önceki sürüm varsayılan listelerin adresini de saklıyordu.
    const older = stored.some((item) => !item.custom && item.url);

    const list = DEFAULT_LISTS.map((base) => {
      const saved = byId.get(base.id) || (base.id === 'adguard-turkish' ? byId.get('easylist-turkey') : null);
      // Bu liste önceki sürümde yanlış tanıtılıp açık geliyordu.
      const keep = saved && !(older && base.id === 'adguard-popups');
      return { ...base, mirrors: base.mirrors || [], enabled: keep ? saved.enabled !== false : base.enabled };
    });
    for (const item of stored) {
      if (!item.custom || !/^https:\/\//i.test(String(item.url)) || list.some((other) => other.id === item.id)) continue;
      list.push({
        id: String(item.id),
        name: String(item.name || item.url),
        description: { tr: '', en: '' },
        url: String(item.url),
        mirrors: [],
        enabled: item.enabled !== false,
        custom: true,
      });
    }
    return list;
  }

  _write(list, reason) {
    const compact = list.map((item) => (item.custom
      ? { id: item.id, name: item.name, url: item.url, enabled: item.enabled, custom: true }
      : { id: item.id, enabled: item.enabled }));
    if (JSON.stringify(compact) === JSON.stringify(store.get().filterLists)) return false;
    store.patch({ filterLists: compact }, reason);
    return true;
  }

  setEnabled(id, enabled) {
    this._write(this.definitions().map((item) => (item.id === id ? { ...item, enabled: Boolean(enabled) } : item)), 'lists-toggle');
    return this.updateAll();
  }

  add({ url, name } = {}) {
    const address = String(url || '').trim();
    let host;
    try { host = new URL(address).hostname; } catch { host = ''; }
    if (!host || !/^https:\/\//i.test(address)) throw new Error(say('The address of a list must start with https://', 'Liste adresi https:// ile başlamalıdır.'));
    const list = this.definitions();
    if (list.some((item) => item.url === address)) throw new Error(say('This list has already been added.', 'Bu liste zaten ekli.'));

    list.push({ id: `custom-${Date.now().toString(36)}`, name: String(name || '').trim().slice(0, 80) || host, url: address, enabled: true, custom: true });
    this._write(list, 'lists-add');
    return this.updateAll();
  }

  remove(id) {
    const list = this.definitions();
    const target = list.find((item) => item.id === id);
    if (!target?.custom) throw new Error(say('Only lists that you added can be deleted. Built-in lists can be switched off.', 'Yalnızca sizin eklediğiniz listeler silinebilir. Hazır listeleri kapatabilirsiniz.'));
    this._write(list.filter((item) => item !== target), 'lists-remove');
    fs.rmSync(textFile(id), { force: true });
    delete state.get().lists[id];
    state.touch();
    return this.updateAll();
  }

  /**
   * Süresi gelen listeleri indirir ve motoru yeniden derler. Aynı anda tek
   * güncelleme çalışır; bu sırada gelen istek, biten güncellemenin ardından koşar.
   *
   * @returns {Promise<{ ok: boolean, updated: string[], failed: string[] }>}
   */
  updateAll({ force = false } = {}) {
    if (!this.running) {
      this.running = this._update(force).finally(() => {
        this.running = null;
        this.emit('updated', this.summary());
      });
      return this.running;
    }
    if (!this.queued) {
      const next = { force };
      this.queued = next;
      next.promise = this.running.catch(() => {}).then(() => {
        this.queued = null;
        return this.updateAll({ force: next.force });
      });
    }
    this.queued.force ||= force;
    return this.queued.promise;
  }

  async _update(force) {
    const wanted = this.definitions().filter((item) => item.enabled);
    const result = { ok: true, updated: [], failed: [] };

    if (netwatch.isOnline()) {
      const due = wanted.filter((item) => force || this._isDue(item));
      let next = 0;
      const worker = async () => {
        while (next < due.length) {
          const item = due[next];
          next += 1;
          const outcome = await this._refresh(item);
          if (outcome === 'updated') result.updated.push(item.id);
          if (outcome === 'failed') result.failed.push(item.id);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, due.length) }, worker));
      await this._refreshResources(force);
    }

    try {
      const lists = [];
      for (const item of wanted) {
        const text = readText(textFile(item.id));
        if (text) lists.push({ id: item.id, text });
      }
      const built = await blocker.rebuild({ lists, resources: readText(resourcesFile()) });
      for (const [id, count] of Object.entries(built.perList)) Object.assign(entry(id), count);
    } catch (err) {
      result.ok = false;
      result.error = err.message;
      log.error('filter', `Lists could not be compiled: ${err.message}`);
    }

    state.touch();
    return result;
  }

  _isDue(item) {
    const info = state.get().lists[item.id] || {};
    if (info.retryAt > Date.now()) return false;
    return !fs.existsSync(textFile(item.id)) || Date.now() - (info.checkedAt || 0) > DAY_MS;
  }

  /** Tek listeyi yeniler: önce asıl adres, olmazsa yedekleri. */
  async _refresh(item) {
    const info = entry(item.id);
    const file = textFile(item.id);
    const have = fs.existsSync(file);
    this.updating.add(item.id);

    try {
      const found = await download(item, have ? info : {});
      if (found) {
        writeText(file, found.text);
        Object.assign(info, { etag: found.etag, url: found.url, lines: found.lines, updatedAt: Date.now() });
      }
      Object.assign(info, { checkedAt: Date.now(), error: null, failures: 0, retryAt: 0 });
      return found ? 'updated' : 'unchanged';
    } catch (err) {
      info.failures = (info.failures || 0) + 1;
      info.error = err.message;
      info.retryAt = Date.now() + Math.min(RETRY_BASE_MS * 2 ** (info.failures - 1), RETRY_MAX_MS);
      log.warn('filter', `"${item.name}" could not be downloaded: ${err.message}`);
      return 'failed';
    } finally {
      this.updating.delete(item.id);
    }
  }

  async _refreshResources(force) {
    const info = state.get().resources;
    const file = resourcesFile();
    const have = fs.existsSync(file);
    if (have && !force && Date.now() - (info.checkedAt || 0) < RESOURCES_MS) return;
    if (!force && info.retryAt > Date.now()) return;

    const { fetchText } = require('../net/fetch');
    for (const url of RESOURCES) {
      try {
        const answer = await fetchText(url, { etag: have && info.url === url ? info.etag : undefined });
        if (answer.status === 200) {
          if (!usableResources(answer.text)) throw new Error('unexpected format');
          writeText(file, answer.text);
          Object.assign(info, { etag: answer.etag, url, updatedAt: Date.now() });
        }
        Object.assign(info, { checkedAt: Date.now(), error: null, failures: 0, retryAt: 0 });
        return;
      } catch (err) {
        info.error = err.message;
      }
    }
    info.failures = (info.failures || 0) + 1;
    info.retryAt = Date.now() + Math.min(RETRY_BASE_MS * 2 ** (info.failures - 1), RETRY_MAX_MS);
    log.warn('filter', `Script resources could not be downloaded: ${info.error}`);
  }

  /** Açılışta: derlenmiş listeler hemen yüklenir, eksik ve eskiyen arka planda yenilenir. */
  async warmUp() {
    try {
      this._write(this.definitions(), 'lists-migrate');
      await blocker.load();
      this.emit('updated', this.summary());
      if (!blocker.ready || this._anyDue()) this.updateAll().catch(() => {});
    } catch (err) {
      log.error('filter', `Lists could not be prepared: ${err.message}`);
    }
  }

  _anyDue() {
    if (this.definitions().some((item) => item.enabled && this._isDue(item))) return true;
    const info = state.get().resources;
    return !(info.retryAt > Date.now()) && Date.now() - (info.checkedAt || 0) > RESOURCES_MS;
  }

  startAutoUpdate() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (netwatch.isOnline() && this._anyDue()) this.updateAll().catch(() => {});
    }, HEARTBEAT_MS);
    this.timer.unref();
  }

  /** Listeler gerçekten güncel mi? Sorun yoksa `ok` doğrudur. */
  health() {
    const enabled = this.definitions().filter((item) => item.enabled);
    const info = (item) => state.get().lists[item.id] || {};
    const brief = (item) => ({ id: item.id, name: item.name, error: info(item).error || null });

    const never = enabled.filter((item) => !fs.existsSync(textFile(item.id)));
    const failing = enabled.filter((item) => !never.includes(item) && (info(item).failures || 0) >= UNHEALTHY_AFTER);
    const stale = enabled.filter((item) => !never.includes(item) && Date.now() - (info(item).checkedAt || 0) > 3 * DAY_MS);
    return {
      ok: !never.length && !failing.length && !stale.length,
      never: never.map(brief),
      failing: failing.map(brief),
      stale: stale.map(brief),
    };
  }

  summary() {
    const data = state.get();
    return {
      ...blocker.summary(),
      health: this.health(),
      updating: Boolean(this.running),
      resourcesAt: data.resources.updatedAt || null,
      lists: this.definitions().map((item) => {
        const info = data.lists[item.id] || {};
        return {
          id: item.id,
          name: item.name,
          description: item.description ? say(item.description.en, item.description.tr) : '',
          url: item.url,
          enabled: item.enabled,
          custom: Boolean(item.custom),
          updatedAt: info.updatedAt || null,
          checkedAt: info.checkedAt || null,
          network: info.network || 0,
          cosmetic: info.cosmetic || 0,
          error: info.error || null,
          failures: info.failures || 0,
          retryAt: info.retryAt || null,
          updating: this.updating.has(item.id),
        };
      }),
    };
  }
}

// ------------------------------------------------------------------ indirme

/**
 * @returns {Promise<null | { text: string, etag: string|null, url: string, lines: number }>}
 *   liste değişmemişse null
 */
async function download(item, info) {
  const { fetchText } = require('../net/fetch');
  let failure = null;

  for (const url of [item.url, ...(item.mirrors || [])]) {
    try {
      const answer = await fetchText(url, { etag: info.url === url ? info.etag : undefined, maxBytes: MAX_LIST_BYTES });
      if (answer.status === 304) return null;
      const text = await expand(answer.text, answer.finalUrl, fetchText, 0, { left: MAX_INCLUDES });
      return { text, etag: answer.etag, url, lines: verify(text, info.lines) };
    } catch (err) {
      failure = failure || err;
    }
  }
  throw failure;
}

/**
 * `!#include dosya` satırlarının yerine dosyanın içeriğini koyar. Yalnızca
 * listenin kendi sunucusundan, sınırlı sayıda ve derinlikte.
 */
async function expand(text, baseUrl, fetchText, depth, budget) {
  if (!text.includes('!#include ')) return text;
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const [, name] = /^!#include +(\S+)/.exec(lines[i]) || [];
    if (!name) continue;
    lines[i] = '';

    const target = new URL(name, baseUrl);
    if (target.origin !== new URL(baseUrl).origin || depth >= INCLUDE_DEPTH) continue;
    if (budget.left <= 0) throw new Error(say('the list asks for too many extra files', 'liste çok fazla ek dosya istiyor'));
    budget.left -= 1;

    const part = await fetchText(target.href, { maxBytes: MAX_LIST_BYTES });
    lines[i] = await expand(part.text, part.finalUrl, fetchText, depth + 1, budget);
  }
  return lines.join('\n');
}

/** Gelen metin gerçekten bir liste mi? Kural sayısını döndürür. */
function verify(text, previous = 0) {
  if (/^\s*<(?:!doctype|html|\?xml)/i.test(text.slice(0, 300))) throw new Error(say('a web page came instead of a list', 'liste yerine bir web sayfası geldi'));
  let lines = 0;
  for (const line of text.split('\n')) {
    const first = line.trimStart()[0];
    if (first && first !== '!' && first !== '[') lines += 1;
  }
  if (!lines) throw new Error(say('the list is empty', 'liste boş geldi'));
  if (previous > 1000 && lines < 20) throw new Error(say('the list is almost empty, keeping the old one', 'liste neredeyse boş geldi, eskisi korundu'));
  return lines;
}

/** Dosya, kitaplığın bu sürümünün anladığı biçimde mi? */
function usableResources(text) {
  try {
    const engine = new FiltersEngine();
    engine.updateResources(text, 'check');
    return engine.resources.scriptlets.length > 20;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------- dosyalar

function directory() {
  return paths.ensureDir(path.join(paths.root(), 'filters'));
}

function textFile(id) {
  return path.join(directory(), `${String(id).replace(/[^a-z0-9-]/gi, '_').slice(0, 60)}.txt`);
}

function resourcesFile() {
  return path.join(directory(), 'resources.json');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function writeText(file, text) {
  fs.writeFileSync(`${file}.tmp`, text, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

function entry(id) {
  const { lists } = state.get();
  if (!lists[id]) lists[id] = {};
  return lists[id];
}

module.exports = new FilterLists();
module.exports.DEFAULT_LISTS = DEFAULT_LISTS;
module.exports.__test = { expand, verify, state };
