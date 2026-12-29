'use strict';

const { SideStore } = require('./sidestore');

/**
 * Güne göre sayaçlar; Etkinlik ekranındaki özet buradan gelir.
 *
 * Ziyaret edilen adresler diske yazılmaz. Kalıcı olan yalnızca sayılar ve
 * kullanıcının kendi listesindeki sitelerin kimlikleridir.
 */

const KEEP_DAYS = 14;

const state = new SideStore('history', { days: {} });
/** Koruma açıksa, süresi henüz deftere yazılmamış bölümün başlangıcı. */
let since = null;

const emptyDay = () => ({ proxyRequests: 0, proxyBlocked: 0, uptimeMs: 0, sites: {} });
const emptySite = () => ({ requests: 0, requestsBlocked: 0 });

/** Yerel saate göre; özet kullanıcının gününe göre okunur. */
function dayKey(at) {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function dayOf(at = Date.now()) {
  const { days } = state.get();
  const key = dayKey(at);
  if (!days[key]) {
    days[key] = emptyDay();
    for (const old of Object.keys(days).sort().slice(0, -KEEP_DAYS)) delete days[old];
  }
  return days[key];
}

function add(target, delta) {
  for (const key of Object.keys(target)) if (typeof delta[key] === 'number') target[key] += delta[key];
}

/** @param {{ proxyRequests?: number, proxyBlocked?: number }} delta */
function bump(delta) {
  add(dayOf(), delta);
  state.touch();
}

/** @param {{ requests?: number, requestsBlocked?: number }} delta */
function bumpSite(siteId, delta) {
  add(dayOf().sites[siteId] ??= emptySite(), delta);
  state.touch();
}

function markProtection(active, at = Date.now()) {
  if (active) { since ??= at; return; }
  settle(at);
  since = null;
}

/** Açık kalınan süreyi yazar; gece yarısını aşan bölüm iki güne ayrılır. */
function settle(at = Date.now()) {
  while (since !== null && since < at) {
    const end = Math.min(at, new Date(since).setHours(24, 0, 0, 0));
    dayOf(since).uptimeMs += end - since;
    since = end;
    state.touch();
  }
}

/**
 * Son `days` günün özeti.
 * @returns {{ days: object[], totals: object, sites: Object<string, { requests: number, requestsBlocked: number }> }}
 */
function summary(days = 7, now = Date.now()) {
  settle(now);
  const stored = state.get().days;
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(now);
    const day = dayKey(date.setDate(date.getDate() - (days - 1 - index)));
    return { ...emptyDay(), ...stored[day], day };
  });

  const { sites: _none, ...totals } = emptyDay();
  const sites = {};
  for (const day of daily) {
    add(totals, day);
    for (const [id, counters] of Object.entries(day.sites)) add(sites[id] ??= emptySite(), counters);
  }
  return { days: daily.map(({ sites: _sites, ...rest }) => rest), totals, sites };
}

function clear() {
  state.clear();
  if (since !== null) since = Date.now();
}

module.exports = { bump, bumpSite, markProtection, summary, clear };
