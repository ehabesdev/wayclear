'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { load, dataDir } = require('./ortam');

const sysproxy = load('system/sysproxy');
const windows = load('system/windows');
const paths = load('core/paths');

// Gerçek ayara dokunulmaz: bütün yazımlar bu deneme anahtarına gider.
// program.test.js aynı anda koşar, onun anahtarı ayrıdır.
const KEY = 'HKCU\\Software\\GecitDenemeAyar';
const options = { key: KEY, backupFile: path.join(dataDir, 'vekil-yedek.json') };
const PAC = 'http://127.0.0.1:18180/0123456789abcdef/gecit.pac?v=1';

const reg = (...args) => execFileSync('reg.exe', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString('latin1');
const drop = () => { try { reg('delete', KEY, '/f'); } catch { /* yok */ } };

function seed(values) {
  drop();
  reg('add', KEY, '/f');
  for (const [name, value] of Object.entries(values)) {
    reg('add', KEY, '/v', name, '/t', typeof value === 'number' ? 'REG_DWORD' : 'REG_SZ', '/d', String(value), '/f');
  }
}

const values = () => sysproxy.__test.parse(reg('query', KEY));

beforeEach(() => { fs.rmSync(options.backupFile, { force: true }); });
after(drop);

test('PAC adresi yazılır ve iz bırakmadan kaldırılır', async () => {
  seed({ ProxyEnable: 0 });
  const on = await sysproxy.enable(PAC, options);
  assert.equal(on.ok, true);
  assert.equal(values().AutoConfigURL, PAC);
  assert.equal((await sysproxy.status(options)).ours, true);

  const off = await sysproxy.disable(options);
  assert.equal(off.ok, true);
  assert.deepEqual(values(), { ProxyEnable: 0 });
  assert.equal(fs.existsSync(options.backupFile), false);
  assert.ok(on.ms < 1000 && off.ms < 1000, `açma ${on.ms} ms, kapama ${off.ms} ms`);
});

test('kullanıcının kendi PAC adresi ve proxy ayarı geri gelir', async () => {
  const own = { ProxyEnable: 1, ProxyServer: 'vekil.sirket.example:3128', ProxyOverride: '<local>', AutoConfigURL: 'http://ayar.sirket.example/ag.pac' };
  seed(own);
  await sysproxy.enable(PAC, options);
  assert.equal(values().AutoConfigURL, PAC);
  const { restored } = await sysproxy.disable(options);
  assert.equal(restored, 'previous');
  assert.deepEqual(values(), own);
});

test('başka bir programın yerel proxy ayarına dokunulmaz', async () => {
  const fiddler = { ProxyEnable: 1, ProxyServer: '127.0.0.1:8888' };
  seed(fiddler);
  assert.equal((await sysproxy.clearStale(null, options)).cleaned, false);
  assert.deepEqual(values(), fiddler);
  await sysproxy.enable(PAC, options);
  await sysproxy.disable(options);
  assert.deepEqual(values(), fiddler);
});

test('başka bir programın yerel PAC adresi bizim sanılmaz', async () => {
  const other = { ProxyEnable: 0, AutoConfigURL: 'http://127.0.0.1:1234/proxy.pac' };
  seed(other);
  assert.equal((await sysproxy.clearStale(null, options)).cleaned, false);
  assert.deepEqual(values(), other);
});

test('çökmeden sonra kalan adres temizlenir, özgün ayar geri gelir', async () => {
  seed({ ProxyEnable: 1, ProxyServer: 'vekil.sirket.example:3128' });
  await sysproxy.enable(PAC, options);   // sonra program çöktü
  assert.equal((await sysproxy.clearStale(null, options)).cleaned, true);
  assert.deepEqual(values(), { ProxyEnable: 1, ProxyServer: 'vekil.sirket.example:3128' });
});

test('0.1 sürümünden kalan yerel proxy temizlenir', async () => {
  seed({ ProxyEnable: 1, ProxyServer: '127.0.0.1:8080', ProxyOverride: '<local>;127.*' });
  fs.writeFileSync(options.backupFile, JSON.stringify({ enable: 0, server: '', override: '', autoUrl: '', savedAt: 1 }));
  assert.equal((await sysproxy.clearStale(null, options)).cleaned, true);
  assert.deepEqual(values(), { ProxyEnable: 0 });
  assert.equal(fs.existsSync(options.backupFile), false);
});

test('üst üste açma ve kapamada son istek geçerli olur', async () => {
  seed({ ProxyEnable: 0 });
  await Promise.all([
    sysproxy.enable(PAC, options), sysproxy.disable(options), sysproxy.enable(PAC, options), sysproxy.disable(options),
  ]);
  assert.deepEqual(values(), { ProxyEnable: 0 });
});

test('DNS yedeği: eski biçim okunur, özgün adres ezilmez', () => {
  const { rememberOriginal, writeBackup, clearUnusedBackups } = windows.__test;
  const guid = '{AAAAAAAA-0000-0000-0000-000000000001}';
  fs.writeFileSync(paths.networkBackupFile(), JSON.stringify({ version: 2, adapters: { [guid]: {
    adapter: 'Wi-Fi', index: 5, guid, previousDns: ['8.8.8.8'], previousDnsV6: [], wasAutomatic: false, wasAutomaticV6: true, savedAt: 1,
  } } }));
  assert.deepEqual(windows.readBackup()[guid.toLowerCase()].v4, ['8.8.8.8']);

  rememberOriginal({ guid, name: 'Wi-Fi' }, { 4: ['127.0.0.1'], 6: [] });
  assert.deepEqual(windows.readBackup()[guid.toLowerCase()].v4, ['8.8.8.8']);

  clearUnusedBackups(new Set());
  assert.equal(fs.existsSync(paths.networkBackupFile()), false);

  writeBackup({});
  rememberOriginal({ guid, name: 'Wi-Fi' }, { 4: ['127.0.0.1', '1.1.1.1'], 6: ['::1'] });
  assert.deepEqual(windows.readBackup()[guid.toLowerCase()], {
    guid: guid.toLowerCase(), name: 'Wi-Fi', v4: ['1.1.1.1'], v6: [], savedAt: windows.readBackup()[guid.toLowerCase()].savedAt,
  });
  writeBackup({});
});

/** Betiği HKLM yerine deneme anahtarında, ağ kartına dokunan komutların taklitleriyle çalıştırır. */
function runUndoScript(script) {
  const interfaces = (kind) => `HKCU:\\Software\\GecitDenemeAyar\\${kind}\\Parameters\\Interfaces\\{AAAA}`;
  const fake = `
function Get-NetAdapter { [pscustomobject]@{ ifIndex = 7; InterfaceGuid = '{AAAA}' } }
function Set-DnsClientServerAddress($InterfaceIndex, $ServerAddresses, [switch]$ResetServerAddresses) {
  $list = @($ServerAddresses)
  "kart $InterfaceIndex $(if ($ResetServerAddresses) { 'otomatik' } else { $list -join ' ' })"
  Set-ItemProperty '${interfaces('Tcpip')}' NameServer ((@($list) -notmatch ':') -join ',')
  Set-ItemProperty '${interfaces('Tcpip6')}' NameServer ((@($list) -match ':') -join ',')
}
function Clear-DnsClientCache { 'önbellek boşaltıldı' }
function Get-NetFirewallRule { }
function schtasks.exe { "görev $args" }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
`;
  const encoded = Buffer.from(fake + script.replaceAll('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\', 'HKCU:\\Software\\GecitDenemeAyar\\'), 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim().split(/\r?\n/);
}

test('geri alma görevi her ağın kendi DNS adresini yerine koyar', async () => {
  drop();
  const servers = (kind, name, value) => reg('add', `${KEY}\\${kind}\\Parameters\\Interfaces\\${name}`, '/v', 'NameServer', '/t', 'REG_SZ', '/d', value, '/f');
  const read = (kind, name) => /NameServer\s+REG_SZ[ \t]*(.*)/.exec(reg('query', `${KEY}\\${kind}\\Parameters\\Interfaces\\${name}`, '/v', 'NameServer'))[1].trim();
  // A takılı, elle ayarlıydı; B takılı değil, elle ayarlıydı; C takılı değil, otomatikti ve bir Wi-Fi ağı saklıyor; D bizim değil.
  for (const name of ['{AAAA}', '{BBBB}', '{CCCC}', '{CCCC}\\56455A']) { servers('Tcpip', name, '127.0.0.1'); servers('Tcpip6', name, '::1'); }
  servers('Tcpip', '{DDDD}', '1.1.1.1');
  const entry = (guid, v4, v6) => [guid, { guid, name: guid, v4, v6, savedAt: 1 }];
  windows.__test.writeBackup(Object.fromEntries([entry('{aaaa}', ['8.8.8.8', '8.8.4.4'], ['2001:4860:4860::8888']), entry('{bbbb}', ['9.9.9.9'], ['2620:fe::fe']), entry('{cccc}', [], [])]));

  assert.deepEqual(runUndoScript(windows.__test.undoScript()), [
    'kart 7 otomatik', 'kart 7 8.8.8.8 8.8.4.4 2001:4860:4860::8888', 'önbellek boşaltıldı', 'görev /delete /tn Wayclear /f',
  ]);
  assert.deepEqual(['{AAAA}', '{BBBB}', '{CCCC}', '{CCCC}\\56455A'].map((name) => [read('Tcpip', name), read('Tcpip6', name)]), [
    ['8.8.8.8,8.8.4.4', '2001:4860:4860::8888'], ['9.9.9.9', '2620:fe::fe'], ['', ''], ['', ''],
  ]);
  assert.equal(read('Tcpip', '{DDDD}'), '1.1.1.1');
  windows.__test.writeBackup({});
});

test('geri alma görevinin tanımını Windows geçerli sayar', async () => {
  // 1: kaydetme, yalnızca denetle
  const script = (await windows.__test.undoTask()).replace(", 6, 'S-1-5-18'", ", 1, 'S-1-5-18'");
  assert.match(script, /, 1, 'S-1-5-18'/);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ErrorActionPreference = 'Stop'\ntry {\n${script}\n} catch { exit 3 }`, 'utf16le').toString('base64')], { stdio: 'ignore' });
  assert.doesNotMatch(windows.__test.undoScript(), /["%\n]/);
});

test('izinli betiğin sonucu boruyla geri gelir', async () => {
  windows.__test.pretendElevated(true);
  try {
    assert.deepEqual(await windows.runElevated('  $x = 1 + 1', 'deneme'), { ok: true });
    const failed = await windows.runElevated("  throw 'ğüşiöç olmadı'", 'deneme');
    assert.deepEqual(failed, { ok: false, error: 'ğüşiöç olmadı' });
  } finally {
    windows.__test.pretendElevated(null);
  }
});

test('ağ durumu PowerShell açmadan, hızlı okunur', async () => {
  const started = Date.now();
  assert.equal(typeof await windows.isDnsRedirected(), 'boolean');
  assert.equal(typeof (await load('system/firewall').status()).exists, 'boolean');
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
});
