'use strict';

const fs = require('node:fs');
const { ipcMain, shell, app, dialog, clipboard, BrowserWindow } = require('electron');

const controller = require('./controller');
const dnsServer = require('./dns/server');
const doh = require('./dns/doh');
const proxyServer = require('./proxy/server');
const eventlog = require('./proxy/eventlog');
const upstream = require('./proxy/upstream');
const ca = require('./proxy/ca');
const blocker = require('./rules/blocker');
const filterLists = require('./rules/filterlists');
const presets = require('./rules/presets');
const services = require('./rules/services');
const certwatch = require('./net/certwatch');
const health = require('./net/health');
const moves = require('./net/moves');
const { diagnose } = require('./net/diagnose');
const { ID } = require('./core/product');
const language = require('./core/language');
const { say } = language;
const store = require('./core/store');
const secrets = require('./core/secrets');
const history = require('./core/history');
const paths = require('./core/paths');
const log = require('./core/logger');

/**
 * Ana süreç ile arayüz arasındaki köprü. `CALLS` tablosundaki her işlev
 * `grup:ad` kanalından çağrılır (bkz. preload.js).
 */

/** Tek bir sayfa yüzlerce istek üretir; olaylar bu aralıkla toplu gönderilir. */
const FLUSH_MS = 250;
const MAX_BATCH = 200;

/** Arayüzün doğrudan değiştirebildiği ayarlar; koleksiyonların kendi işlevleri var. */
const OPEN_SETTINGS = {
  ui: ['language', 'theme', 'startMinimized', 'closeToTray'],
  dns: ['listenPort', 'provider', 'fallbackProvider', 'customDohUrl', 'blockAdDomains', 'blockMode'],
  proxy: ['listenPort', 'autoConfigureSystem', 'tlsFragment', 'dpiLearn'],
  socks: ['enabled', 'listenPort'],
  network: ['targetAdapter'],
  useFilterLists: true,
  checkSites: true,
};
/** Bunlar değişince sunucular yeniden açılır. */
const NEEDS_RESTART = [['dns', 'listenPort'], ['proxy', 'listenPort'], ['proxy', 'autoConfigureSystem'], ['socks', 'enabled'], ['socks', 'listenPort']];

const SITE_FIELDS = ['host', 'aliases', 'includeSubdomains', 'enabled', 'note', 'access', 'adblock'];
const KEPT_FIELDS = [...SITE_FIELDS, 'bundleId'];

const site = (id) => {
  const found = store.findSite(id);
  if (!found) throw new Error(say('This site is no longer in the list.', 'Bu site artık listede değil.'));
  return found;
};

const cleanHost = (value) => {
  const host = store.normalizeHost(value);
  if (!host) throw new Error(say('This is not a valid address.', 'Bu geçerli bir adres değil.'));
  return host;
};

/** Vekil parolaları arayüze hiç gitmez; yalnızca kayıtlı olup olmadıkları bildirilir. */
function publicConfig() {
  const config = store.get();
  return { ...config, upstreams: config.upstreams.map(secrets.redactUpstream) };
}

const CALLS = {
  app: {
    start: async () => ({
      version: app.getVersion(),
      language: language.current(),
      config: publicConfig(),
      status: controller.status(),
      health: health.results(),
      lists: filterLists.summary(),
      services: services.serviceSummaries(),
      presets: presets.presetSummaries(),
      providers: Object.values(presets.DOH_PROVIDERS).map(({ id, name, note }) => ({ id, name, note: say(note.en, note.tr) })),
      dataFolder: paths.root(),
    }),
    status: () => ({ status: controller.status() }),
    openLink: async (url) => {
      if (!/^https?:\/\//i.test(String(url))) throw new Error('Only web addresses can be opened.');
      await shell.openExternal(url);
    },
    openDataFolder: async () => { await shell.openPath(paths.root()); },
    copy: (text) => { clipboard.writeText(String(text ?? '')); },
    checkOld: () => controller.checkOld(),
    removeOldCertificate: () => controller.removeOldCertificate(),
  },

  protection: {
    start: () => controller.start(),
    stop: () => controller.stop(),
    pause: () => controller.pause(),
    allPrograms: (enabled) => controller.setAllPrograms(Boolean(enabled)),
    reclaim: () => controller.reclaim(),
    cleanLeftovers: () => controller.cleanLeftovers(),
  },

  sites: {
    add: (input) => ({ site: store.addSite(pick(input, SITE_FIELDS)) }),
    update: (id, changes) => ({ site: store.updateSite(id, pick(changes, SITE_FIELDS)) }),
    remove: (id) => ({ ok: store.removeSite(id) }),
    /** Az önce silinenleri bütün ayarlarıyla geri koyar. */
    restore: (list) => { store.addSites(list.map((item) => pick(item, KEPT_FIELDS))); },
    check: async (id) => ({ result: await health.check(id) }),
    /** Taşınan sitenin yeni adresini de listeye alır. */
    follow: (id, host) => {
      const found = site(id);
      const target = moves.registrable(cleanHost(host));
      return { site: store.updateSite(id, { aliases: [...found.aliases.filter((alias) => alias !== target), target] }) };
    },
    diagnose: async (host) => ({ result: await diagnose(host) }),
    import: importSites,
    export: exportSites,
  },

  /** Bir sitenin bağlandığı üçüncü taraf adresler ve tek tıkla engelleme. */
  traffic: {
    forSite: (id) => {
      const found = site(id);
      const pageUrl = `https://${found.host}/`;
      return {
        hosts: eventlog.forSite(id).map((record) => ({
          ...record,
          blockedNow: blocker.matchHost(record.host, { pageUrl, siteId: id }),
          byUser: found.adblock.blockPatterns.includes(record.host),
        })),
      };
    },
    block: (id, host) => {
      const target = cleanHost(host);
      const { blockPatterns } = site(id).adblock;
      return { site: store.updateSite(id, { adblock: { blockPatterns: [...new Set([...blockPatterns, target])] } }) };
    },
    unblock: (id, host) => {
      const blockPatterns = site(id).adblock.blockPatterns.filter((pattern) => pattern !== host);
      return { site: store.updateSite(id, { adblock: { blockPatterns } }) };
    },
  },

  services: {
    add: (id) => {
      const wanted = services.sitesForService(id);
      if (!wanted.length) throw new Error(`Unknown service: ${id}`);
      const { added, skipped } = store.addSites(wanted);
      return { added: added.length, skipped: skipped.length };
    },
    remove: (id) => store.removeSitesByBundle(id),
  },

  allowlist: {
    set: (list) => {
      const allowlist = [...new Set((Array.isArray(list) ? list : []).map(allowEntry).filter(Boolean))];
      store.patch({ allowlist }, 'allowlist');
      return { allowlist };
    },
  },

  upstreams: {
    add: (input) => ({ upstream: secrets.redactUpstream(store.addUpstream(input)) }),
    remove: (id) => ({ ok: store.removeUpstream(id) }),
    /** `{ id }` kayıtlı bir vekili, tam tanım henüz kaydedilmemiş olanı sınar. */
    test: (input) => upstream.test(input?.host ? input : store.get().upstreams.find(({ id }) => id === input?.id)),
  },

  schedules: {
    add: (input) => ({ rule: store.addSchedule(input) }),
    update: (id, changes) => ({ rule: store.updateSchedule(id, changes) }),
    remove: (id) => ({ ok: store.removeSchedule(id) }),
  },

  settings: {
    patch: async (partial) => {
      const clean = {};
      for (const [group, keys] of Object.entries(OPEN_SETTINGS)) {
        if (partial?.[group] === undefined) continue;
        clean[group] = keys === true ? partial[group] : pick(partial[group], keys);
      }
      const before = store.get();
      const restart = NEEDS_RESTART.some(([group, key]) => clean[group]?.[key] !== undefined && clean[group][key] !== before[group][key]);
      store.patch(clean, 'settings');
      const result = restart ? await controller.applyServerSettings() : { ok: true };
      return { ...result, config: publicConfig() };
    },
    reset: async () => {
      await controller.stop();
      const next = store.defaults();
      const { language, installerLanguage } = store.get().ui;
      Object.assign(next.ui, { language, installerLanguage });
      store.set(next, 'reset');
      history.clear();
      eventlog.clear();
      filterLists.updateAll().catch(() => {});
      return { config: publicConfig() };
    },
  },

  certificate: {
    install: () => ca.installToStore(),
    remove: () => ca.removeFromStore(),
    renew: () => ca.renew(),
    reveal: () => { shell.showItemInFolder(paths.caCertFile()); },
  },

  dns: {
    test: async (id) => ({ result: await doh.measureLatency(id) }),
    clearCache: () => { dnsServer.cache.clear(); },
  },

  lists: {
    update: async (force) => ({ ...await filterLists.updateAll({ force: force !== false }), summary: filterLists.summary() }),
    toggle: async (id, enabled) => ({ ...await filterLists.setEnabled(id, enabled), summary: filterLists.summary() }),
    add: async (input) => ({ ...await filterLists.add(input), summary: filterLists.summary() }),
    remove: async (id) => ({ ...await filterLists.remove(id), summary: filterLists.summary() }),
  },

  alerts: {
    acknowledge: (host, kind) => certwatch.acknowledge(host, kind),
  },

  report: {
    /** Site kimlikleri burada ada çevrilir; geçmiş modülü site listesini bilmez. */
    summary: (days) => {
      const summary = history.summary(Number(days) || 7);
      const sites = Object.entries(summary.sites).map(([id, counters]) => ({ id, host: store.findSite(id)?.host || null, ...counters }));
      return { report: { ...summary, sites } };
    },
    clear: () => { history.clear(); eventlog.clear(); },
  },

  logs: {
    recent: (limit) => ({ entries: log.recent(Number(limit) || 400) }),
    clear: () => log.clear(),
    reveal: async () => { await shell.openPath(paths.logsDir()); },
  },
};

function pick(source, keys) {
  const out = {};
  for (const key of keys) if (source?.[key] !== undefined) out[key] = source[key];
  return out;
}

/** "*.ornek.com" alt adları da kapsar. */
function allowEntry(value) {
  const text = String(value).trim().toLowerCase();
  const wildcard = text.startsWith('*.');
  const host = store.normalizeHost(wildcard ? text.slice(2) : text);
  return host && (wildcard ? `*.${host}` : host);
}

async function importSites() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    filters: [{ name: say('List', 'Liste'), extensions: ['txt', 'json'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return { ok: false, cancelled: true };

  const text = fs.readFileSync(filePaths[0], 'utf8').replace(/^\ufeff/, '');
  let entries;
  let newAllowed = 0;
  if (/^\s*[[{]/.test(text)) {
    const parsed = JSON.parse(text);
    entries = (Array.isArray(parsed) ? parsed : parsed.sites || []).map((item) => (typeof item === 'string' ? { host: item } : item));
    if (Array.isArray(parsed.allowlist)) {
      const before = store.get().allowlist;
      const { allowlist } = CALLS.allowlist.set([...before, ...parsed.allowlist]);
      newAllowed = allowlist.length - before.length;
    }
  } else {
    entries = text.split(/\r?\n/).map((line) => line.split('#')[0].trim()).filter(Boolean).map((host) => ({ host }));
  }
  const { added, skipped } = store.addSites(entries.map((item) => pick(item, KEPT_FIELDS)));
  return { added: added.length, skipped, newAllowed };
}

async function exportSites() {
  const { canceled, filePath } = await dialog.showSaveDialog({
    defaultPath: `${ID}-${say('sites', 'siteler')}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { ok: false, cancelled: true };
  const { sites, allowlist } = store.get();
  fs.writeFileSync(filePath, JSON.stringify({ exportedAt: new Date().toISOString(), sites, allowlist }, null, 2), 'utf8');
  return { path: filePath };
}

// ------------------------------------------------------------------- olaylar

const pending = { traffic: [], log: [] };
let flushTimer = null;

function broadcast(event, payload) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(`event:${event}`, payload);
  }
}

function queue(kind, entry) {
  pending[kind].push(entry);
  if (pending[kind].length > MAX_BATCH) pending[kind].shift();
  flushTimer ??= setTimeout(() => {
    flushTimer = null;
    for (const name of Object.keys(pending)) {
      if (pending[name].length) broadcast(name, pending[name].splice(0));
    }
  }, FLUSH_MS);
}

/** Yalnızca kendi penceremizin sayfası çağırabilir. */
const isOurPage = ({ senderFrame }) => senderFrame && !senderFrame.parent && senderFrame.url.startsWith('file:');

function register() {
  for (const [group, names] of Object.entries(CALLS)) {
    for (const [name, handler] of Object.entries(names)) {
      ipcMain.handle(`${group}:${name}`, async (event, ...args) => {
        if (!isOurPage(event)) return { ok: false, error: 'Not allowed' };
        try {
          return { ok: true, ...await handler(...args) };
        } catch (err) {
          log.error('ui', `${group}:${name}: ${err.message}`);
          return { ok: false, error: err.message };
        }
      });
    }
  }

  proxyServer.on('request', (event) => queue('traffic', event));
  dnsServer.on('query', (event) => queue('traffic', { ...event, kind: 'dns' }));
  log.on('entry', (entry) => queue('log', entry));

  controller.on('state', (state) => broadcast('status', state));
  store.on('changed', ({ reason }) => broadcast('config', { reason, language: language.current(), config: publicConfig() }));
  health.on('changed', () => broadcast('health', health.results()));
  filterLists.on('updated', (summary) => broadcast('lists', summary));
}

module.exports = { register };
