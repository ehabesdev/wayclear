'use strict';

const { SideStore } = require('../core/sidestore');
const strategies = require('./strategies');
const moves = require('../net/moves');
const netwatch = require('../net/netwatch');
const store = require('../core/store');
const log = require('../core/logger');

/**
 * Hangi ağda, hangi adreste hangi yöntemin geçtiği.
 *
 * Yan dosyaya yazılır: `store` her değişiklikte kural indeksini yeniden kurar,
 * bu bilgi ise bağlantı sırasında güncellenir. Yalnızca ilk yöntemin kesildiği
 * adresler kaydedilir.
 */

const MAX_HOSTS = 300;
const MAX_NETWORKS = 20;
/** Öğrenilen yöntem üst üste bu kadar başarısız olursa bırakılır. */
const FAILURE_THRESHOLD = 2;
const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
/** Bekletme bu kadar kez görülünce ağın özelliği sayılır; aynı anda olanlar bir kez sayılır. */
const LATE_LIMIT = 3;
const LATE_GAP_MS = 10_000;

const state = new SideStore('dpi', { networks: {} });

/** Bulunulan ağın kaydı. */
function network(create = false) {
  const all = state.get().networks;
  const id = netwatch.networkId();
  if (!all[id] && create) all[id] = { hosts: {} };
  return all[id] || { hosts: {} };
}

function usable(entry) {
  return Boolean(entry && strategies.get(entry.strategy)
    && entry.failures < FAILURE_THRESHOLD
    && Date.now() - entry.okAt < STALE_AFTER_MS);
}

/** Bu ağda bu adres için öğrenilmiş yöntem; yoksa null. */
function pick(hostname) {
  const entry = learning() && network().hosts[normalize(hostname)];
  return usable(entry) ? entry.strategy : null;
}

/** Bu ağda, aynı sitenin herhangi bir adresinde en son işe yarayan yöntem; yoksa null. */
function sitePick(hostname) {
  const domain = moves.registrable(hostname);
  return newest((host) => host === domain || host.endsWith(`.${domain}`));
}

/** Bu ağda en son işe yarayan yöntem; yoksa null. */
function networkPick() {
  return newest(() => true);
}

/** "Bölmeden geçti" o sunucuya özgüdür, başka adresler hakkında bir şey söylemez. */
function newest(fits) {
  if (!learning()) return null;
  let best = null;
  for (const [host, entry] of Object.entries(network().hosts)) {
    if (entry.strategy === 'none' || !fits(host) || !usable(entry)) continue;
    if (!best || entry.okAt >= best.okAt) best = entry;
  }
  return best && best.strategy;
}

function remember(hostname, strategy) {
  if (!learning() || !strategies.get(strategy)) return;
  const here = network(true);
  here.hosts[normalize(hostname)] = { strategy, okAt: Date.now(), failures: 0 };
  evict(here.hosts, MAX_HOSTS, (item) => item.okAt);
  evict(state.get().networks, MAX_NETWORKS, (item) => Math.max(0, ...Object.values(item.hosts).map((entry) => entry.okAt)));
  state.touch();
  log.info('connection', `Found a working method: ${strategy}`);
}

/** Adres engelli değilmiş: bölünmemiş ileti de yanıtlandı, ama geç. Kaydı silinir. */
function noteLate(hostname) {
  if (!learning()) return;
  const here = network(true);
  delete here.hosts[normalize(hostname)];
  const { count = 0, at = 0 } = here.late || {};
  const since = Date.now() - at;
  if (since > LATE_GAP_MS) here.late = { count: since < STALE_AFTER_MS ? count + 1 : 1, at: Date.now() };
  state.touch();
  log.debug('connection', `${normalize(hostname)}: held back, not blocked`);
}

/** Bu ağdaki süzgeç, engelli olmayan adresleri de incelerken bekletiyor mu? */
function holds() {
  const late = learning() && network().late;
  return Boolean(late && late.count >= LATE_LIMIT && Date.now() - late.at < STALE_AFTER_MS);
}

/** Öğrenilen yöntem bu kez geçmediyse sayılır; eşikte unutulur. */
function noteFailure(hostname, strategy) {
  const entry = network().hosts[normalize(hostname)];
  if (!entry || entry.strategy !== strategy) return;
  entry.failures += 1;
  state.touch();
}

function clear() {
  state.update((data) => { data.networks = {}; });
}

function evict(map, limit, age) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return;
  keys.sort((a, b) => age(map[a]) - age(map[b]))
    .slice(0, keys.length - limit)
    .forEach((key) => delete map[key]);
}

function learning() {
  return store.get().proxy?.dpiLearn !== false;
}

function normalize(hostname) {
  return String(hostname || '').trim().toLowerCase();
}

module.exports = { pick, sitePick, networkPick, holds, remember, noteLate, noteFailure, clear };
module.exports.__test = { network };
