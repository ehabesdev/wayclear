'use strict';

/**
 * Tarayıcıya verilen vekil betiği (PAC).
 *
 * Sondaki `DIRECT` bilerek var: uygulama çökse ya da kapansa bile tarayıcı
 * doğrudan bağlanır, internet kesilmez. Yerel ağ ve izin listesi hiç uğramaz.
 */
function script({ port, allowlist }) {
  const exact = [];
  const suffixes = [];
  for (const raw of allowlist) {
    const entry = String(raw).trim().toLowerCase();
    if (!/^(\*\.)?[a-z0-9.-]+$/.test(entry)) continue;
    if (entry.startsWith('*.')) suffixes.push(entry.slice(2));
    else exact.push(entry);
  }
  const table = (list) => `{${list.map((name) => `${JSON.stringify(name)}:1`).join(',')}}`;

  return `var exact=${table(exact)},suffix=${table(suffixes)};
function FindProxyForURL(url, host) {
  host = host.toLowerCase().replace(/\\.$/, '');
  if (host.indexOf('.') < 0 && host.indexOf(':') < 0) return 'DIRECT';
  if (/^(10|127|192\\.168|169\\.254|172\\.(1[6-9]|2[0-9]|3[01]))(\\.[0-9]{1,3}){1,3}$/.test(host)) return 'DIRECT';
  if (/^\\[?(::1|f[cde][0-9a-f]{2}:.*)\\]?$/.test(host)) return 'DIRECT';
  if (/\\.(local|localhost|lan|home|internal|intranet|localdomain|home\\.arpa)$/.test(host)) return 'DIRECT';
  if (exact.hasOwnProperty(host)) return 'DIRECT';
  for (var i = host.indexOf('.'); i >= 0; i = host.indexOf('.', i + 1)) {
    if (suffix.hasOwnProperty(host.slice(i + 1))) return 'DIRECT';
  }
  return 'PROXY 127.0.0.1:${port}; DIRECT';
}
`;
}

module.exports = { script };
