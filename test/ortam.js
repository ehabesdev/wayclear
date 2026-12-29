'use strict';

/**
 * Sınama ortamı: `electron` modülü taklit edilir, veriler geçici klasöre yazılır.
 * Kullanıcının ayarlarına, sertifika deposuna ve Windows ayarlarına dokunulmaz.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayclear-test-'));

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  return request === 'electron' ? 'electron' : originalResolve.call(this, request, ...rest);
};
require.cache.electron = {
  id: 'electron',
  filename: 'electron',
  loaded: true,
  exports: { app: { getPath: () => dataDir, getVersion: () => '0.0.0-test' } },
};

/** `src/main` altındaki bir modülü yükler. */
const load = (name) => require(path.join(__dirname, '..', 'src', 'main', name));

load('core/logger').setLevel(process.env.GUNLUK || 'error');
load('core/store').load();

process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* geçici klasör */ }
});

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Sunucuyu geri döngüde boş bir porta açar. */
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** Verilen adları bu bilgisayara çözdürür; başka hiçbir ad çözülmez. */
function fakeNames(names) {
  const resolver = load('dns/resolve');
  resolver.addressesFor = async (host) => {
    if (names.includes(host) || host === '127.0.0.1') return ['127.0.0.1'];
    throw Object.assign(new Error(`"${host}" adında bir adres yok`), { code: 'ENOTFOUND' });
  };
}

module.exports = { load, wait, listen, fakeNames, dataDir };
