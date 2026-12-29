'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { domainToASCII } = require('node:url');
const { EventEmitter } = require('node:events');

const paths = require('./paths');
const log = require('./logger');
const secrets = require('./secrets');
const { say } = require('./language');

const { CA_NAME } = require('./product');

const SCHEMA_VERSION = 2;

/** Yeni kurulumda yüklenen varsayılanlar. */
function defaults() {
  return {
    version: SCHEMA_VERSION,

    ui: {
      language: 'en',           // 'en' | 'tr'
      installerLanguage: '',    // kurulumda son seçilen dil
      theme: 'auto',            // 'auto' | 'light' | 'dark'
      startMinimized: false,
      closeToTray: true,
    },

    dns: {
      listenHost: '127.0.0.1',
      listenPort: 53,
      provider: 'cloudflare',   // presets.DOH_PROVIDERS anahtarı
      fallbackProvider: 'google',
      customDohUrl: '',
      cacheEnabled: true,
      cacheMaxEntries: 8000,
      minTtl: 30,
      maxTtl: 86400,
      blockMode: 'zero',        // 'zero' (0.0.0.0) | 'nxdomain'
      timeoutMs: 5000,
      // DNS "hangi sayfadayım" bilgisini görmez; açılırsa engel her yerde geçerli olur.
      blockAdDomains: false,
      // Tarayıcıya HTTP/3'ü duyuran kayıtlar; UDP bizden geçmediği için elenir.
      stripHttpsRecords: true,
    },

    proxy: {
      listenHost: '127.0.0.1',
      listenPort: 18180,
      // Kapalıysa tarayıcıyı kullanıcı elle yönlendirir.
      autoConfigureSystem: true,
      // Engel aşma: 'always' her bağlantıda | 'listed' yalnızca listedekilerde | 'off'
      tlsFragment: 'always',
      // İşe yarayan yöntemi ağa ve adrese göre hatırlar.
      dpiLearn: true,
      // Giden UDP/443'ü güvenlik duvarında keser; yönetici izni ister.
      blockQuic: false,
    },

    /** Windows'un vekil ayarına bakmayan programlar için. */
    socks: {
      enabled: true,
      listenHost: '127.0.0.1',
      listenPort: 1080,
    },

    network: {
      // Bütün programların ad sorgularını da şifreler; yönetici izni ister.
      manageAdapterDns: false,
      targetAdapter: '',        // boşsa etkin olan seçilir
    },

    ca: {
      installedInStore: false,
      subject: CA_NAME,
      validDays: 825,
    },

    /** Tamamen kullanıcıya ait; hiçbir site kendiliğinden eklenmez. */
    sites: [],

    /** Hiçbir koşulda dokunulmayan adresler. */
    allowlist: [
      'localhost',
      '*.bankasi.com.tr',
      '*.turkiye.gov.tr',
      '*.windowsupdate.com',
    ],

    /** Harici vekiller (SOCKS5 / HTTP). Site başına atanır. */
    upstreams: [],

    /** Zaman kuralları: { id, name, enabled, hosts, days: [0-6], from, to, mode: 'block'|'allow' } */
    schedules: [],

    /** Açık olan hazır filtre paketleri. */
    enabledPresets: ['reklam-global', 'izleyici-global'],

    /** Abonelik listeleri; ilk açılışta varsayılanlarla dolar. */
    filterLists: [],
    useFilterLists: true,

    /** Listedeki siteler arada bir açılıp çalışıyor mu diye bakılır. */
    checkSites: true,
  };
}

/** Kurulumda seçilen dil; kurulmadan çalıştırılan programda boş. */
function installerLanguage() {
  try {
    const language = fs.readFileSync(path.join(process.resourcesPath, 'language'), 'utf8').trim();
    return ['en', 'tr'].includes(language) ? language : '';
  } catch { return ''; }
}

class Store extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.data = defaults();
    this.loaded = false;
    this._writeTimer = null;
  }

  load() {
    const file = paths.configFile();
    try {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(raw.replace(/^\ufeff/, ''));
        this.data = migrate(mergeDeep(defaults(), parsed));
        log.info('store', 'Settings loaded', { sites: this.data.sites.length });
      } else {
        this.data = defaults();
        log.info('store', 'Settings created');
        this.saveNow();
      }
    } catch (err) {
      log.error('store', `Settings could not be read, using defaults: ${err.message}`);
      // Bozuk dosyayı ezmeden önce yedekle.
      try { if (fs.existsSync(file)) fs.copyFileSync(file, paths.configBackupFile()); } catch { /* yoksay */ }
      this.data = defaults();
      this.saveNow();
    }
    this.loaded = true;

    this._followInstaller();
    this._encryptLegacySecrets();

    // Kural motoru bu modülden önce boş varsayılanlarla kurulmuş olabilir.
    this.emit('changed', { reason: 'loaded', data: this.data });

    return this.data;
  }

  /** Kurulumda başka bir dil seçilmişse program da o dile geçer; yoksa ayarlardaki seçim geçerlidir. */
  _followInstaller() {
    const language = installerLanguage();
    const { ui } = this.data;
    if (!language || language === ui.installerLanguage) return;
    ui.language = language;
    ui.installerLanguage = language;
    this.saveNow();
  }

  _encryptLegacySecrets() {
    if (!secrets.available()) return;

    let changed = 0;
    for (const upstream of this.data.upstreams || []) {
      if (upstream.password && !secrets.isEncrypted(upstream.password)) {
        upstream.password = secrets.protect(upstream.password);
        changed += 1;
      }
    }

    if (changed) {
      log.info('store', `Encrypted ${changed} saved password(s)`);
      this.saveNow();
    }

    this._scrubBackupSecrets();
  }

  /** Bozulma anında alınan yedekte de düz metin parola kalmasın. */
  _scrubBackupSecrets() {
    const file = paths.configBackupFile();
    try {
      if (!fs.existsSync(file)) return;
      // Yedek dosyası BOM ile yazılmış olabilir; `JSON.parse` onu kabul etmiyor.
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
      const list = raw?.upstreams;
      if (!Array.isArray(list)) return;

      let cleaned = 0;
      for (const upstream of list) {
        if (upstream.password && !secrets.isEncrypted(upstream.password)) {
          upstream.password = '';
          cleaned += 1;
        }
      }

      if (cleaned) {
        fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
        log.info('store', `Removed ${cleaned} plain-text password(s) from the backup file`);
      }
    } catch (err) {
      log.warn('store', `Backup file could not be cleaned: ${err.message}`);
    }
  }

  get() {
    return this.data;
  }

  /** Kısmi güncelleme; derin birleştirir, kaydeder ve dinleyicileri uyarır. */
  patch(partial, reason = 'patch') {
    this.data = mergeDeep(this.data, partial);
    this.save();
    this.emit('changed', { reason, data: this.data });
    return this.data;
  }

  /** Tam gövde değişimi gereken durumlar (liste sıralaması, silme vb.). */
  set(nextData, reason = 'set') {
    this.data = nextData;
    this.save();
    this.emit('changed', { reason, data: this.data });
    return this.data;
  }

  // ---------------------------------------------------------------- siteler

  addSite(input) {
    const site = this._insertSite(input);
    this.save();
    this.emit('changed', { reason: 'site-added', data: this.data, site });
    return site;
  }

  /** Toplu ekleme; kural indeksi yalnızca bir kez yeniden kurulur. */
  addSites(inputs) {
    const added = [];
    const skipped = [];

    for (const input of inputs) {
      try {
        added.push(this._insertSite(input));
      } catch (err) {
        skipped.push(`${input?.host || '?'}: ${err.message}`);
      }
    }

    if (added.length) {
      this.save();
      this.emit('changed', { reason: 'sites-imported', data: this.data });
    }
    return { added, skipped };
  }

  _insertSite(input) {
    const host = normalizeHost(input.host);
    if (!host) throw new Error(say('This is not a valid address.', 'Bu geçerli bir adres değil.'));
    if (this._ownerOf(host)) throw new Error(say(`${host} is already in the list.`, `${host} zaten listede.`));

    const site = {
      id: crypto.randomUUID(),
      host,
      // Site taşındıkça eklenen yeni adresler; en yenisi sonda.
      aliases: normalizeHosts(input.aliases).filter((alias) => alias !== host),
      includeSubdomains: input.includeSubdomains !== false,
      enabled: input.enabled !== false,
      note: input.note || '',
      // Hizmet paketinden geldiyse paketin kimliği; "paketi kaldır" yalnızca bunları siler.
      bundleId: input.bundleId || null,
      createdAt: Date.now(),
      access: {
        mode: input.access?.mode || 'doh',        // 'doh' | 'hosts' | 'upstream' | 'off'
        pinnedIp: input.access?.pinnedIp || '',
        upstreamId: input.access?.upstreamId || null,
        // null = genel ayarı izle, true/false = bu site için kesin karar
        fragmentTls: input.access?.fragmentTls ?? null,
        // Boşsa çalışan yöntem kendiliğinden bulunur.
        dpiStrategy: input.access?.dpiStrategy || '',
      },
      adblock: {
        enabled: input.adblock?.enabled === true,  // istenmeden araya girilmez
        presets: input.adblock?.presets || ['reklam-global', 'izleyici-global'],
        blockPatterns: input.adblock?.blockPatterns || [],
        hideSelectors: input.adblock?.hideSelectors || [],
        blockPopups: input.adblock?.blockPopups !== false,
      },
    };

    this.data.sites.push(site);
    return site;
  }

  updateSite(id, changes) {
    const idx = this.data.sites.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error(say('This site is no longer in the list.', 'Bu site artık listede değil.'));

    if (changes.host) {
      const host = normalizeHost(changes.host);
      if (!host) throw new Error(say('This is not a valid address.', 'Bu geçerli bir adres değil.'));
      const owner = this._ownerOf(host);
      if (owner && owner.id !== id) throw new Error(say(`${host} is already in the list.`, `${host} zaten listede.`));
      changes = { ...changes, host };
    }
    if (changes.aliases) changes = { ...changes, aliases: normalizeHosts(changes.aliases) };

    this.data.sites[idx] = mergeDeep(this.data.sites[idx], changes);
    this.save();
    this.emit('changed', { reason: 'site-updated', data: this.data, site: this.data.sites[idx] });
    return this.data.sites[idx];
  }

  removeSite(id) {
    const idx = this.data.sites.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    const [removed] = this.data.sites.splice(idx, 1);
    this.save();
    this.emit('changed', { reason: 'site-removed', data: this.data, site: removed });
    return true;
  }

  findSite(id) {
    return this.data.sites.find((s) => s.id === id) || null;
  }

  _ownerOf(host) {
    return this.data.sites.find((s) => s.host === host || s.aliases?.includes(host)) || null;
  }

  /** Bir hizmet paketinden gelen siteleri kaldırır; elle eklenenlere dokunmaz. */
  removeSitesByBundle(bundleId) {
    if (!bundleId) return { removed: 0 };
    const before = this.data.sites.length;
    this.data.sites = this.data.sites.filter((s) => s.bundleId !== bundleId);
    const removed = before - this.data.sites.length;

    if (removed) {
      this.save();
      this.emit('changed', { reason: 'bundle-removed', data: this.data });
    }
    return { removed };
  }

  // -------------------------------------------------------------- upstreams

  addUpstream(input) {
    const up = {
      id: crypto.randomUUID(),
      name: input.name || `${input.type}://${input.host}:${input.port}`,
      type: input.type === 'http' ? 'http' : 'socks5',
      host: String(input.host || '').trim(),
      port: Number(input.port) || 1080,
      username: input.username || '',
      password: secrets.protect(input.password || ''),
      createdAt: Date.now(),
    };
    if (!up.host) throw new Error(say('Enter the address of the proxy.', 'Ara sunucunun adresini yazın.'));
    this.data.upstreams.push(up);
    this.save();
    this.emit('changed', { reason: 'upstream-added', data: this.data });
    return up;
  }

  // ------------------------------------------------------ zamanlı erişim

  addSchedule(input) {
    const rule = {
      id: crypto.randomUUID(),
      name: String(input.name || '').trim() || say('Untitled rule', 'Adsız kural'),
      enabled: input.enabled !== false,
      hosts: normalizeHosts(input.hosts),
      days: [...new Set((input.days || []).map(Number).filter((d) => d >= 0 && d <= 6))].sort(),
      from: String(input.from || '09:00'),
      to: String(input.to || '17:00'),
      mode: input.mode === 'allow' ? 'allow' : 'block',
      createdAt: Date.now(),
    };

    if (!rule.hosts.length) throw new Error(say('Add at least one address.', 'En az bir adres ekleyin.'));
    if (!rule.days.length) throw new Error(say('Choose at least one day.', 'En az bir gün seçin.'));

    this.data.schedules.push(rule);
    this.save();
    this.emit('changed', { reason: 'schedule-added', data: this.data });
    return rule;
  }

  updateSchedule(id, changes) {
    const index = this.data.schedules.findIndex((r) => r.id === id);
    if (index === -1) throw new Error(say('This rule no longer exists.', 'Bu kural artık yok.'));

    const next = { ...this.data.schedules[index], ...changes };
    if (changes.hosts) next.hosts = normalizeHosts(changes.hosts);
    if (changes.days) next.days = [...new Set(changes.days.map(Number))].sort();

    this.data.schedules[index] = next;
    this.save();
    this.emit('changed', { reason: 'schedule-updated', data: this.data });
    return next;
  }

  removeSchedule(id) {
    const index = this.data.schedules.findIndex((r) => r.id === id);
    if (index === -1) return false;
    this.data.schedules.splice(index, 1);
    this.save();
    this.emit('changed', { reason: 'schedule-removed', data: this.data });
    return true;
  }

  removeUpstream(id) {
    const idx = this.data.upstreams.findIndex((u) => u.id === id);
    if (idx === -1) return false;
    this.data.upstreams.splice(idx, 1);
    // Bu proxy'yi kullanan siteleri DoH'a düşür ki sessizce kopmasınlar.
    for (const site of this.data.sites) {
      if (site.access.upstreamId === id) {
        site.access.upstreamId = null;
        site.access.mode = 'doh';
      }
    }
    this.save();
    this.emit('changed', { reason: 'upstream-removed', data: this.data });
    return true;
  }

  // ------------------------------------------------------------------ disk

  /** Art arda gelen değişiklikler tek yazımda birleşir. */
  save() {
    if (this._writeTimer) return;
    this._writeTimer = setTimeout(() => {
      this._writeTimer = null;
      this.saveNow();
    }, 400);
  }

  saveNow() {
    if (this._writeTimer) {
      clearTimeout(this._writeTimer);
      this._writeTimer = null;
    }
    const file = paths.configFile();
    const tmp = `${file}.tmp`;
    try {
      // Yazma sırasında çökme olursa config.json bozulmasın diye önce geçici dosyaya.
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      log.error('store', `Settings could not be written: ${err.message}`);
    }
  }
}

// ------------------------------------------------------------------ yardımcı

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Diziler değiştirilir, nesneler birleştirilir. */
function mergeDeep(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? mergeDeep(base[key], value) : value;
  }
  return out;
}

/** Alan adı listesini temizler; boş ve tekrar eden girdiler elenir. */
function normalizeHosts(list) {
  return [...new Set(
    (Array.isArray(list) ? list : [])
      .map((entry) => normalizeHost(entry))
      .filter(Boolean),
  )];
}

/** "https://WWW.Ornek.com/yol" → "ornek.com"; Türkçe harfli adlar da kabul edilir. */
function normalizeHost(input) {
  let host = String(input || '').trim().toLowerCase();
  if (!host) return '';
  host = host.replace(/^[a-z0-9+.-]+:\/\//, '');   // şema
  host = host.split('/')[0].split('?')[0].split('#')[0];
  host = host.split('@').pop();                     // kullanıcı bilgisi
  host = host.replace(/:\d+$/, '');                 // port
  host = host.replace(/^www\./, '');
  host = host.replace(/\.$/, '');                   // kök nokta
  if (/[^\x00-\x7f]/.test(host)) host = domainToASCII(host);
  if (!/^[a-z0-9.-]+$/.test(host)) return '';
  if (!host.includes('.')) return host === 'localhost' ? host : '';
  return host;
}

/** Eski ayar dosyalarını adım adım bugünkü biçime getirir. */
function migrate(data) {
  if (data.version < 2) {
    for (const site of data.sites) {
      site.aliases = site.aliases || [];
      if (site.bundleId) site.note = '';   // paketin adı yazılıydı
      delete site.stats;
    }
    delete data.stats;   // sayaçlar artık yalnızca core/history.js'te
    if (data.proxy.listenPort === 8080) data.proxy.listenPort = 18180;
    // Tarayıcı artık yönetici izni gerektirmeyen yoldan yönlendiriliyor; bu ikisi
    // yalnızca diğer programlar içindir ve yeniden açılabilir.
    data.network.manageAdapterDns = false;
    data.proxy.blockQuic = false;
    // Eski sürümün varsayılan yedeğiydi; bazı hatlarda her soruyu geri çeviriyor.
    if (data.dns.fallbackProvider === 'quad9') data.dns.fallbackProvider = data.dns.provider === 'google' ? 'cloudflare' : 'google';
    if (data.dns.fallbackProvider === data.dns.provider) data.dns.fallbackProvider = '';
    if (!['auto', 'light', 'dark'].includes(data.ui.theme)) data.ui.theme = 'auto';
  }
  data.version = SCHEMA_VERSION;
  return data;
}

module.exports = new Store();
module.exports.normalizeHost = normalizeHost;
module.exports.mergeDeep = mergeDeep;
module.exports.defaults = defaults;
