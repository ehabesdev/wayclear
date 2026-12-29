'use strict';

/**
 * Bir sitenin sayfası açıkken hangi üçüncü taraf adreslere gidildi? Kullanıcı
 * kendi kuralını buna bakarak yazar. Yalnızca bellektedir, diske yazılmaz.
 *
 * CONNECT isteği hangi sayfadan geldiğini söylemez; adres, o sırada süzülmüş
 * sayfası açık olan siteye yazılır (`attributedTo`).
 */

const MAX_SITES = 200;
const MAX_HOSTS = 400;
const REFUSED = new Set(['blocked', 'popup']);

/** Site kimliği → Map(adres → { host, requests, blocked }) */
const sites = new Map();

function record({ site, attributedTo, host, action }) {
  const owner = site || attributedTo;
  if (!owner || !host || host === owner.host || host.endsWith(`.${owner.host}`)) return;

  let hosts = sites.get(owner.id);
  if (!hosts) {
    if (sites.size >= MAX_SITES) return;
    sites.set(owner.id, hosts = new Map());
  }
  let entry = hosts.get(host);
  if (!entry) {
    if (hosts.size >= MAX_HOSTS) return;
    hosts.set(host, entry = { host, requests: 0, blocked: 0 });
  }
  entry.requests += 1;
  if (REFUSED.has(action)) entry.blocked += 1;
}

/** Hiç engellenmemiş olanlar önce: kullanıcının karar vereceği satırlar onlardır. */
function forSite(siteId) {
  return [...sites.get(siteId)?.values() || []]
    .sort((a, b) => Boolean(a.blocked) - Boolean(b.blocked) || b.requests - a.requests);
}

const clear = () => sites.clear();

module.exports = { record, forSite, clear };
