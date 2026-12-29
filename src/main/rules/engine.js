'use strict';

const store = require('../core/store');
const presets = require('./presets');
const blocker = require('./blocker');
const log = require('../core/logger');

/**
 * "Bu alan adı kimin, ona ne yapılacak?" sorusunun tek yetkili yanıtı.
 *
 *   1. İzin listesi      → hiçbir katman dokunmaz
 *   2. Kullanıcı siteleri → erişim yolu ve reklam filtresi
 *   3. Geri kalan        → olduğu gibi geçer
 *
 * İndeksler ayar değişince yeniden kurulur; her bağlantıda liste taranmaz.
 */
class RuleEngine {
  constructor() {
    this.allowExact = new Set();
    this.allowSuffixes = new Set();   // "*.ornek.com" → "ornek.com"
    this.sites = new Map();           // ana makine → site
    this.suffixSites = new Map();     // alt alanları da kapsayan girişler
    this.adDomains = new Set();
    this.known = new Map();           // siteId → engelleyiciye verilmiş hâli
    this.rebuild();

    store.on('changed', () => this.rebuild());
  }

  rebuild() {
    const config = store.get();

    this.allowExact.clear();
    this.allowSuffixes.clear();
    for (const raw of config.allowlist || []) {
      const entry = normalize(raw);
      if (entry.startsWith('*.')) this.allowSuffixes.add(entry.slice(2));
      else if (entry) this.allowExact.add(entry);
    }

    this.sites.clear();
    this.suffixSites.clear();
    for (const site of config.sites || []) {
      if (!site.enabled) continue;
      for (const host of [site.host, ...(site.aliases || [])]) {
        this.sites.set(host, site);
        if (site.includeSubdomains) this.suffixSites.set(host, site);
      }
    }

    this.adDomains = presets.domainsForPresets(config.enabledPresets || []);
    this._syncBlocker(config.sites || []);
  }

  /** Sitenin kendi kuralları değiştiyse engelleyiciye bildirir. */
  _syncBlocker(sites) {
    const present = new Set();
    for (const site of sites) {
      if (!site.enabled || !site.adblock?.enabled) continue;
      present.add(site.id);
      const print = JSON.stringify([site.host, site.aliases, site.includeSubdomains, site.adblock]);
      if (this.known.get(site.id) === print) continue;
      try {
        blocker.setSite(site);
        this.known.set(site.id, print);
      } catch (err) {
        log.error('filter', `${site.host}: rules could not be loaded: ${err.message}`);
      }
    }
    for (const id of [...this.known.keys()]) {
      if (present.has(id)) continue;
      this.known.delete(id);
      blocker.removeSite(id);
    }
  }

  isAllowlisted(hostname) {
    const host = normalize(hostname);
    if (this.allowExact.has(host)) return true;
    for (const suffix of eachSuffix(host)) if (this.allowSuffixes.has(suffix)) return true;
    return false;
  }

  /** Ana makinenin ait olduğu kullanıcı sitesi; en özgül giriş kazanır. */
  siteFor(hostname) {
    const host = normalize(hostname);
    const exact = this.sites.get(host);
    if (exact) return exact;
    for (const suffix of eachSuffix(host)) {
      const site = this.suffixSites.get(suffix);
      if (site) return site;
    }
    return null;
  }

  /** Reklam filtresi açık bir siteye aitse o site, değilse null. */
  filteredSite(hostname) {
    if (this.isAllowlisted(hostname)) return null;
    const site = this.siteFor(hostname);
    return site?.adblock.enabled ? site : null;
  }

  /**
   * DNS sunucusunun sorusu.
   * @returns {{ action: 'allow'|'block'|'pin', ip?: string, site: object|null }}
   */
  dnsDecision(hostname) {
    const host = normalize(hostname);
    if (this.isAllowlisted(host)) return { action: 'allow', site: null };

    const site = this.siteFor(host);
    if (site) {
      return site.access.mode === 'hosts' && site.access.pinnedIp
        ? { action: 'pin', ip: site.access.pinnedIp, site }
        : { action: 'allow', site };
    }
    const block = store.get().dns.blockAdDomains && this.isAdDomain(host);
    return { action: block ? 'block' : 'allow', site: null };
  }

  /** Açık paketlerdeki reklam alan adlarından biri mi? */
  isAdDomain(hostname) {
    const host = normalize(hostname);
    if (this.adDomains.has(host)) return true;
    for (const suffix of eachSuffix(host)) if (this.adDomains.has(suffix)) return true;
    return false;
  }
}

function normalize(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

/** "a.b.ornek.com" → "b.ornek.com", "ornek.com", "com" */
function* eachSuffix(host) {
  for (let i = host.indexOf('.'); i !== -1; i = host.indexOf('.', i + 1)) yield host.slice(i + 1);
}

module.exports = new RuleEngine();
module.exports.RuleEngine = RuleEngine;
