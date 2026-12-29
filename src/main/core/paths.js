'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

const { ID } = require('./product');

/**
 * Kalıcı dosyalar tek klasörde durur:
 *   %APPDATA%\<ürün>\
 *     ├── config.json   ayarlar ve site listesi
 *     ├── ca\           kök sertifika ve özel anahtarı
 *     ├── filters\      indirilen reklam listeleri
 *     ├── state\        öğrenilen yöntemler, sayaçlar
 *     └── logs\         günlükler
 */

let rootDir = null;

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function root() {
  if (!rootDir) {
    rootDir = app.getPath('userData');
    ensureDir(rootDir);
  }
  return rootDir;
}

module.exports = {
  ensureDir,
  root,
  configFile: () => path.join(root(), 'config.json'),
  configBackupFile: () => path.join(root(), 'config.backup.json'),
  caDir: () => ensureDir(path.join(root(), 'ca')),
  caCertFile: () => path.join(root(), 'ca', `${ID}-root-ca.pem`),
  caKeyFile: () => path.join(root(), 'ca', `${ID}-root-ca.key`),
  logsDir: () => ensureDir(path.join(root(), 'logs')),
  networkBackupFile: () => path.join(root(), 'network-backup.json'),
  proxyBackupFile: () => path.join(root(), 'proxy-backup.json'),
};
