'use strict';

const net = require('node:net');
const dns = require('node:dns');

const netwatch = require('../net/netwatch');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Bağlanılacak adresi bulur: sabit IP → önbellek → şifreli DNS → sistem.
 *
 * Sistem çözümleyicisine doğrudan güvenilmez: sağlayıcı, engellediği adlar için
 * engel sayfasının adresini verebilir ve bağlantı "başarılı" görünür.
 */

const MIN_TTL_MS = 30_000;
const MAX_TTL_MS = 60 * 60_000;
/** Çözümleyicilere ulaşılamadığında bu yaşa kadar eski adres kullanılır. */
const STALE_MS = 24 * 60 * 60_000;
const NEGATIVE_TTL_MS = 15_000;
/** A yanıtı geldikten sonra AAAA için beklenecek süre (RFC 8305, bölüm 3). */
const AAAA_GRACE_MS = 50;
const MAX_ENTRIES = 3000;
/** Türkiye'de engellenen adlara verilen sayfanın adresleri; gerçek yanıt sayılmaz. */
const BLOCK_PAGES = new Set(['195.175.254.2', '2a01:358:4014:a00::3']);

const cache = new Map();     // ad → { addresses, storedAt, expires }
const running = new Map();   // ad → Promise

netwatch.on('changed', () => clear());

/**
 * @returns {Promise<string[]>}
 * @throws {Error} `code: 'ENOTFOUND'` ad yok, `code: 'EDNS'` çözümleyicilere ulaşılamadı
 */
async function addressesFor(hostname, { refresh = false } = {}) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(host)) return [host];

  const pinned = pinnedAddress(host);
  if (pinned) return [pinned];

  const entry = cache.get(host);
  if (!refresh && entry && entry.expires > Date.now()) {
    if (entry.error) throw entry.error;
    return entry.addresses;
  }

  const active = running.get(host);
  if (active) return active;

  const task = lookup(host, entry).finally(() => running.delete(host));
  running.set(host, task);
  return task;
}

async function lookup(host, previous) {
  try {
    const { addresses, ttl } = await askEncrypted(host);
    if (addresses.length) return remember(host, addresses, ttl);

    // Ad genel DNS'te yok; yalnızca şirket ağı ya da VPN içinde geçerli olabilir.
    const local = (await askSystem(host)).filter(isPrivate);
    if (local.length) return remember(host, local, MIN_TTL_MS);
  } catch (err) {
    log.debug('dns', `Encrypted lookup failed (${host}): ${err.message}`);

    if (previous && previous.addresses && Date.now() - previous.storedAt < STALE_MS) {
      return previous.addresses;
    }
    const system = await askSystem(host);
    if (system.length) return remember(host, system, MIN_TTL_MS);

    throw Object.assign(new Error(say(`The address of ${host} could not be looked up: ${err.message}`, `${host} adresi sorulamadı: ${err.message}`)), { code: 'EDNS', intercepted: err.intercepted });
  }

  const error = Object.assign(new Error(say(`There is no address named ${host}.`, `${host} adında bir adres yok.`)), { code: 'ENOTFOUND' });
  store(host, { error, storedAt: Date.now(), expires: Date.now() + NEGATIVE_TTL_MS });
  throw error;
}

async function askEncrypted(host) {
  const doh = require('./doh');
  const ask = async (type) => {
    const packet = await doh.query({ name: host, type });
    // Genel bir adın bu bilgisayarı göstermesi ya engel yanıtıdır ya da saldırı.
    const records = (packet.answers || []).filter((r) => r.type === type
      && net.isIP(String(r.data)) && isReal(r.data));
    return { addresses: records.map((r) => r.data), ttl: Math.min(...records.map((r) => r.ttl), 3600) };
  };

  const v4 = ask('A');
  if (!netwatch.hasIpv6()) {
    const { addresses, ttl } = await v4;
    return { addresses, ttl: ttl * 1000 };
  }

  const v6 = ask('AAAA').catch(() => ({ addresses: [], ttl: 3600 }));
  const first = await v4.catch(async (err) => {
    const other = await v6;
    if (other.addresses.length) return { addresses: [], ttl: other.ttl };
    throw err;
  });
  const second = first.addresses.length
    ? await Promise.race([v6, new Promise((r) => { setTimeout(() => r({ addresses: [], ttl: 3600 }), AAAA_GRACE_MS); })])
    : await v6;

  return {
    addresses: interleave(second.addresses, first.addresses),
    ttl: Math.min(first.ttl, second.ttl) * 1000,
  };
}

function askSystem(host) {
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, found) => {
      resolve(err ? [] : found.map((entry) => entry.address).filter(isReal));
    });
  });
}

/** Kullanıcının siteye elle yazdığı IP adresi. */
function pinnedAddress(host) {
  const decision = require('../rules/engine').dnsDecision(host);
  return decision.action === 'pin' && net.isIP(decision.ip) ? decision.ip : null;
}

function remember(host, addresses, ttlMs) {
  const ttl = Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Number(ttlMs) || MIN_TTL_MS));
  store(host, { addresses, storedAt: Date.now(), expires: Date.now() + ttl });
  return addresses;
}

function store(host, entry) {
  cache.delete(host);
  cache.set(host, entry);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

/** İki adres ailesini dönüşümlü sıralar; bağlantı denemeleri ayrıca yarıştırılır. */
function interleave(primary, secondary) {
  const out = [];
  for (let i = 0; i < Math.max(primary.length, secondary.length); i += 1) {
    if (i < primary.length) out.push(primary[i]);
    if (i < secondary.length) out.push(secondary[i]);
  }
  return out;
}

function isLoopback(ip) {
  return /^127\./.test(ip) || ip === '::1' || ip === '::';
}

function isReal(ip) {
  return !isLoopback(ip) && ip !== '0.0.0.0' && !BLOCK_PAGES.has(ip);
}

function isPrivate(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)
    || /^f[cd]/i.test(ip);
}

function clear() {
  cache.clear();
}

module.exports = { addressesFor, clear, isPrivate, isLoopback };
