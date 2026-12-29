'use strict';

/**
 * Programın kendisini (src/main/main.js) sınama kılıfıyla açar; program.test.js kullanır.
 * Veriler ayrı klasöre, Windows ayarı deneme anahtarına yazılır. İzin penceresi
 * açacak işler çalıştırılmaz, yalnızca kaydedilir. Pencere ekranda görünmez.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, shell, BrowserWindow } = require('electron');

const root = process.env.KOK;
/** KAYNAK verilirse paketlenmiş program sınanır: dist/win-unpacked/resources/app.asar/src/main */
const source = process.env.KAYNAK || path.join(__dirname, '..', 'src', 'main');
app.setPath('appData', root);
app.setPath('userData', path.join(root, 'wayclear'));
Object.defineProperty(process, 'resourcesPath', { value: root });   // kurulumda seçilen dil burada durur

const load = (name) => require(path.join(source, name));
const note = (text) => fs.appendFileSync(path.join(root, 'isler.txt'), `${text}\n`);

const target = { key: process.env.ANAHTAR, backupFile: path.join(root, 'vekil-yedek.json') };
const sysproxy = load('system/sysproxy');
const { enable, disable, status, clearStale } = sysproxy;
Object.assign(sysproxy, {
  enable: (url) => enable(url, target),
  disable: () => disable(target),
  status: () => status(target),
  clearStale: (url) => clearStale(url, target),
});

const windows = load('system/windows');
windows.runElevated = async (_body, description) => { note(`izin: ${description}`); return { ok: false, error: 'sınama' }; };
windows.isDnsRedirected = async () => false;
windows.runUndo = async () => false;
load('system/firewall').status = async () => ({ exists: false });

const ca = load('proxy/ca');
let installed = process.env.KURULU === '1';
ca.installToStore = async () => { note('sertifika kur'); installed = true; await ca.verifyInstalled(); return { ok: true }; };
ca.isInStore = async () => installed;
ca.deleteFromStore = async () => { note('sertifika sil'); installed = false; return true; };
load('net/netwatch').isOnline = () => false;   // liste indirilmez, site yoklanmaz

shell.openExternal = async (url) => note(`bağlantı: ${url}`);
for (const name of ['show', 'focus', 'restore']) BrowserWindow.prototype[name] = () => note(`pencere: ${name}`);

/** Sınama buradan soru sorar; gövdedeki kod ana süreçte çalışır. */
if (process.env.KAPI) {
  http.createServer(async (req, res) => {
    let code = '';
    for await (const chunk of req) code += chunk;
    try {
      const page = (script) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`(async()=>{${script}})()`);
      const value = await new Function('load', 'page', 'app', 'BrowserWindow', `return (async()=>{${code}})()`)(load, page, app, BrowserWindow);
      res.end(JSON.stringify({ value }));
    } catch (err) { res.end(JSON.stringify({ error: err.stack })); }
  }).listen(Number(process.env.KAPI), '127.0.0.1');
}

load('main');
