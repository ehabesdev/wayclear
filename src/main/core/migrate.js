'use strict';

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const { ID } = require('./product');

/**
 * 0.1 sürümü "Geçit" adıyla yayımlandı. Ayarlar yeni klasöre bir kez kopyalanır;
 * eski klasöre dokunulmaz. Eski kök sertifika yeni sürümde kullanılmaz: anahtarı
 * diskte korumasız duruyordu. Kaldırılması kullanıcıya bırakılır.
 */
const OLD_ID = 'gecit';
const OLD_EXE = 'Gecit.exe';

const FILES = [
  'config.json', 'proxy-backup.json', 'network-backup.json',
  // Kayıtlı vekil parolalarını açan anahtar; Windows hesabına bağlıdır.
  'Local State',
  path.join('state', 'dpi.json'), path.join('state', 'certwatch.json'), path.join('state', 'history.json'),
];

const oldFolder = () => path.join(app.getPath('appData'), OLD_ID);

/** Electron hazır olmadan, ayarlar okunmadan önce çağrılır. */
function run() {
  const target = app.getPath('userData');
  const source = oldFolder();
  if (ID === OLD_ID || path.resolve(source) === path.resolve(target)) return false;
  if (exists(path.join(target, 'config.json')) || !exists(path.join(source, 'config.json'))) return false;

  fs.mkdirSync(path.join(target, 'state'), { recursive: true });
  // Ayar dosyası en son: yarım kalan bir geçiş sonraki açılışta yinelenir.
  for (const name of [...FILES.slice(1), FILES[0]]) {
    try { fs.copyFileSync(path.join(source, name), path.join(target, name)); } catch { /* o dosya hiç oluşmamış */ }
  }
  return true;
}

/**
 * Eski sürümden kalanlar.
 * @returns {Promise<{ certificate: string|null, running: boolean }>}
 *   `certificate`: Windows deposunda duran eski kök sertifikanın parmak izi
 */
async function leftovers() {
  if (ID === OLD_ID || !fs.existsSync(oldFolder())) return { certificate: null, running: false };
  const [certificate, running] = await Promise.all([oldCertificate(), isOldRunning()]);
  return { certificate, running };
}

async function oldCertificate() {
  let thumbprint;
  try {
    const pem = fs.readFileSync(path.join(oldFolder(), 'ca', 'gecit-root-ca.pem'), 'utf8');
    thumbprint = new crypto.X509Certificate(pem).fingerprint.replaceAll(':', '');
  } catch { return null; }
  return await require('../proxy/ca').isInStore(thumbprint) ? thumbprint : null;
}

function isOldRunning() {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/fi', `imagename eq ${OLD_EXE}`, '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10_000 }, (err, output) => {
      resolve(!err && output.toLowerCase().includes(OLD_EXE.toLowerCase()));
    });
  });
}

/** Eski kök sertifikayı depodan kaldırır (Windows onay ister) ve anahtarını siler. */
async function removeOldCertificate() {
  const thumbprint = await oldCertificate();
  if (thumbprint && !await require('../proxy/ca').deleteFromStore(thumbprint)) {
    return { ok: false, error: require('./language').say(
      'The old certificate is still there. Choose "Yes" in the window that Windows shows.',
      'Eski sertifika yerinde duruyor. Windows\'un gösterdiği pencerede "Evet"i seçin.',
    ) };
  }
  fs.rmSync(path.join(oldFolder(), 'ca'), { recursive: true, force: true });
  return { ok: true };
}

function exists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

module.exports = { run, leftovers, removeOldCertificate };
