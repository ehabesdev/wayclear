'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * PAC adresini Windows kullanıcı ayarına yazar ve geri alır.
 *
 * Asıl yol yalnızca reg.exe'dir: hızlıdır, yönetici hakkı istemez ve Chromium
 * anahtarı kendisi izlediği için ona yeter. Ayarı bellekte tutan WinINet
 * programlarına arka plandaki PowerShell haber verir.
 */

const SETTINGS = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const DEFAULT_KEY = `HKCU\\${SETTINGS}`;
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

const REG_TIMEOUT_MS = 10_000;
const NOTICE_TIMEOUT_MS = 15_000;
/** Kapanış duyuruyu en çok bu kadar bekler. */
const NOTICE_WAIT_MS = 4_000;
/** Bu süre içindeki değişiklikler tek duyuruda birleşir. */
const NOTICE_DELAY_MS = 300;

const BACKUP_VERSION = 2;

const TYPES = {
  ProxyEnable: 'REG_DWORD',
  ProxyServer: 'REG_SZ',
  ProxyOverride: 'REG_SZ',
  AutoConfigURL: 'REG_SZ',
  AutoDetect: 'REG_DWORD',
};

/**
 * Bizim adresimiz: http://127.0.0.1:<port>/<anahtar>/... .pac
 *
 * Port ve anahtar değişebildiği için adresin kendisi değil biçimi tanınır.
 * Klasör şartı, başka yerel programların "/proxy.pac" adreslerini dışarıda
 * bırakır. Desen C# tarafında da kullanılır, iki dilde de geçerli kalmalı.
 */
const OURS = /^http:\/\/(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]):\d{1,5}\/[^/?#\s]+\/[^?#\s]*\.pac(?:\?\S*)?$/i;

/** Eski sürümün ProxyServer'a yazdığı biçim; "http=...;https=..." listeleri onun değildir. */
const LOOPBACK_SERVER = /^(?:https?:\/\/)?(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]|::1)(?::\d{1,5})?$/i;

const isOurs = (url) => typeof url === 'string' && OURS.test(url);
const isLoopbackServer = (server) => typeof server === 'string' && LOOPBACK_SERVER.test(server.trim());

/**
 * Yerel proxy'yi eski sürüm mü yazmış? Bunu yalnızca onun `version` alanı olmayan
 * yedeği gösterir. Yedek yoksa ayar Fiddler gibi başka bir programındır.
 */
const isLegacy = (server, backup) => isLoopbackServer(server) && Boolean(backup) && !backup.version;

// -------------------------------------------------------------- kayıt defteri

function run(program, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(path.join(SYSTEM32, program), args, {
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'latin1',
    }, (err, stdout, stderr) => {
      if (!err) {
        resolve(stdout);
        return;
      }
      // Node'un kendi iletisi bütün komut satırını, yani adresteki anahtarı da taşır.
      const reason = err.killed ? say('did not finish in time', 'zamanında bitmedi') : say(`failed (${err.code})`, `başarısız oldu (${err.code})`);
      reject(Object.assign(new Error(`${path.basename(program)} ${reason}`), { code: err.code, stderr }));
    });
  });
}

const reg = (...args) => run('reg.exe', args, REG_TIMEOUT_MS);

const LINE = new RegExp(`^ {4}(${Object.keys(TYPES).join('|')}) {4}REG_\\w+(?: {4}(.*))?$`, 'i');

/** "reg query" çıktısı → { ProxyEnable: 1, AutoConfigURL: '...' }; olmayan değer nesnede de yoktur. */
function parse(output) {
  const values = {};
  for (const line of String(output).split(/\r?\n/)) {
    const [, found, data = ''] = LINE.exec(line) || [];
    if (!found) continue;
    const name = Object.keys(TYPES).find((known) => known.toLowerCase() === found.toLowerCase());
    values[name] = TYPES[name] === 'REG_DWORD' ? Number(data) : data;
  }
  return values;
}

/**
 * Çıkış kodu 1, anahtarın olmadığını da okunamadığını da anlatır; ikisini ayıran
 * tek şey çevrilmiş iletidir. Boş nesne yerine null döner ki çağıran, "ayar yok"
 * sanıp yedeği silmesin.
 */
async function read(key) {
  try {
    return parse(await reg('query', key));
  } catch (err) {
    if (err.code === 1) return null;
    throw err;
  }
}

/** Yalnızca farklı olan değerleri yazar, null olanı siler. Bir şey değiştiyse true döner. */
async function apply(key, values, wanted) {
  const writes = Object.entries(wanted)
    .filter(([name, value]) => value !== (values[name] ?? null))
    .map(([name, value]) => (value === null
      ? reg('delete', key, '/v', name, '/f')
      : reg('add', key, '/v', name, '/t', TYPES[name], '/d', String(value), '/f')));

  // Biri başarısız olsa da hepsi beklenir: sıradaki iş yarım kalmış yazımla çakışmasın.
  const failed = (await Promise.allSettled(writes)).find((write) => write.status === 'rejected');
  if (failed) throw failed.reason;
  return writes.length > 0;
}

// -------------------------------------------------------------------- yedek

// Electron yalnızca burada gerekir; modül düz Node'da da yüklenebilmeli.
const backupFile = (options) => options?.backupFile || require('../core/paths').proxyBackupFile();

/** Eski sürümün yedeği aynı alanları taşır, yalnızca `version` alanı yoktur. */
function readBackup(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('system', `Proxy backup could not be read: ${err.message}`);
    return null;
  }
}

/** Önce geçici dosyaya: yarım yazılmış bir yedek kullanıcının ayarını kaybettirir. */
function writeBackup(file, backup) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(backup, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

function removeBackup(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    log.warn('system', `Proxy backup could not be deleted: ${err.message}`);
  }
}

/** Yedekteki, kullanıcıya ait PAC adresi. */
const ownUrl = (backup) => (backup?.autoUrl && !isOurs(backup.autoUrl) ? backup.autoUrl : null);

/**
 * Kullanıcının ayarını üzerine yazılmadan önce yedekler.
 *
 * Değerlerde bizden bir iz varsa onun ayarı zaten yedektedir. İz yoksa okunanlar
 * onun güncel ayarıdır ve ortada kalmış eski bir yedeğin yerine geçer.
 */
function remember(file, values) {
  if (!values && fs.existsSync(file)) return;

  const { ProxyEnable = 0, ProxyServer = '', ProxyOverride = '', AutoConfigURL: autoUrl = '', AutoDetect } = values || {};
  if (isOurs(autoUrl)) return;
  // reg.exe boruya konsolun kod sayfasıyla yazar; ASCII dışı harfler geri yüklenince bozuk çıkardı.
  if (/[^\x20-\x7e]/.test(autoUrl)) throw new Error(say('the script address that Windows uses now cannot be saved', 'Windows\'un şu an kullandığı betik adresi yedeklenemiyor'));

  const found = readBackup(file);
  const old = isLegacy(ProxyServer, found) ? found : null;
  if (old && !autoUrl) return;

  writeBackup(file, old ? { ...old, autoUrl } : {
    version: BACKUP_VERSION,
    enable: ProxyEnable,
    server: ProxyServer,
    override: ProxyOverride,
    autoUrl,
    autoDetect: AutoDetect,
    savedAt: Date.now(),
  });
}

/** Bizden kalanların yerine yazılacak değerler; kalan yoksa boş nesne. */
function undo(values, backup, activeUrl) {
  const { AutoConfigURL: url, ProxyServer: server } = values;
  const ours = isOurs(url) && url !== activeUrl;
  const leftover = isLegacy(server, backup);
  if (!ours && !leftover) return {};

  const wanted = {};
  if (ours || !url) wanted.AutoConfigURL = ownUrl(backup);
  if (leftover || (backup && !backup.version && !server)) {
    wanted.ProxyEnable = backup.enable ? 1 : 0;
    wanted.ProxyServer = backup.server || null;
    wanted.ProxyOverride = backup.override || null;
  }
  return wanted;
}

// ------------------------------------------------------------------- duyuru

/**
 * AutoConfigURL yalnızca yerel ağ bağlantısının ayarıdır. VPN ve çevirmeli
 * bağlantılar "Connections" altındaki kendi kayıtlarını kullanır; betik, adresimiz
 * kayıtlıyken etkin olan böyle bir bağlantıya da adresi ekler, kaldırılınca geri alır.
 *
 * Kendi proxy'si ya da betiği olan bağlantıya dokunmaz: şirket ağına onunla
 * çıkılıyordur. Böylece önceki durum hep "betik yok"tur ve ayrıca yedeklenmez.
 *
 * Ne yapacağını çalıştığı andaki kayıttan okur; geciken bir duyuru eski durumu
 * geri getiremez. Süreç hemen bittiği için ayrılan bellek geri verilmez.
 */
const NOTICE_SCRIPT = String.raw`$ProgressPreference = 'SilentlyContinue'
Add-Type -IgnoreWarnings -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

public static class ProxyNotice {
  const string Settings = @"${SETTINGS}";
  const int Refresh = 37, SettingsChanged = 39, PerConnection = 75;
  const int Flags = 1, ScriptUrl = 4, FlagsUi = 10;
  const int Direct = 1, Manual = 2, Script = 4;

  [StructLayout(LayoutKind.Explicit, Size = 8)]
  struct Slot { [FieldOffset(0)] public int Number; [FieldOffset(0)] public IntPtr Text; }

  [StructLayout(LayoutKind.Sequential)]
  struct Option { public int Id; public Slot Value; }

  [StructLayout(LayoutKind.Sequential)]
  struct OptionList { public int Size; public IntPtr Connection; public int Count; public int Error; public IntPtr Options; }

  [DllImport("wininet.dll", EntryPoint = "InternetSetOptionW")]
  static extern bool SetOption(IntPtr handle, int option, IntPtr buffer, int size);

  [DllImport("wininet.dll", EntryPoint = "InternetSetOptionW")]
  static extern bool SetOption(IntPtr handle, int option, ref OptionList list, int size);

  [DllImport("wininet.dll", EntryPoint = "InternetQueryOptionW")]
  static extern bool QueryOption(IntPtr handle, int option, ref OptionList list, ref int size);

  [DllImport("wininet.dll", EntryPoint = "InternetGetConnectedStateExW", CharSet = CharSet.Unicode)]
  static extern bool GetState(out int state, StringBuilder name, int length, int reserved);

  static void Tell() {
    SetOption(IntPtr.Zero, SettingsChanged, IntPtr.Zero, 0);
    SetOption(IntPtr.Zero, Refresh, IntPtr.Zero, 0);
  }

  static bool Exchange(bool write, string connection, Option[] options) {
    int size = Marshal.SizeOf(typeof(Option));
    IntPtr memory = Marshal.AllocHGlobal(size * options.Length);
    for (int i = 0; i < options.Length; i++) Marshal.StructureToPtr(options[i], memory + i * size, false);

    OptionList list = new OptionList();
    list.Size = Marshal.SizeOf(typeof(OptionList));
    list.Connection = Marshal.StringToHGlobalUni(connection);
    list.Count = options.Length;
    list.Options = memory;

    int length = list.Size;
    bool done = write
      ? SetOption(IntPtr.Zero, PerConnection, ref list, length)
      : QueryOption(IntPtr.Zero, PerConnection, ref list, ref length);
    for (int i = 0; i < options.Length; i++) {
      options[i] = (Option)Marshal.PtrToStructure(memory + i * size, typeof(Option));
    }
    return done;
  }

  static bool Read(string connection, out int flags, out string url) {
    Option[] options = new Option[2];
    options[0].Id = FlagsUi;
    options[1].Id = ScriptUrl;
    bool done = Exchange(false, connection, options);
    flags = options[0].Value.Number;
    url = Marshal.PtrToStringUni(options[1].Value.Text) ?? "";
    return done;
  }

  static bool Write(string connection, int flags, string url) {
    Option[] options = new Option[2];
    options[0].Id = Flags;
    options[0].Value.Number = flags;
    options[1].Id = ScriptUrl;
    options[1].Value.Text = Marshal.StringToHGlobalUni(url);
    return Exchange(true, connection, options);
  }

  static bool Add(string url, Regex ours) {
    int state, flags;
    string current;
    StringBuilder buffer = new StringBuilder(260);
    if (!GetState(out state, buffer, buffer.Capacity, 0) || (state & 1) == 0) return false;

    string vpn = buffer.ToString();
    if (vpn == "" || !Read(vpn, out flags, out current)) return false;
    if (current == url && (flags & Script) != 0) return true;
    if (!ours.IsMatch(current) && (current != "" || (flags & Manual) != 0)) return false;

    bool done = Write(vpn, flags | Direct | Script, url);
    if (done) Tell();
    return done;
  }

  static void Remove(Regex ours) {
    int flags;
    string current;
    using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Settings + @"\Connections")) {
      if (key == null) return;
      foreach (string name in key.GetValueNames()) {
        if (name == "DefaultConnectionSettings" || name == "SavedLegacySettings") continue;
        if (!Read(name, out flags, out current) || !ours.IsMatch(current)) continue;
        if (Write(name, flags & ~Script, "")) Tell();
      }
    }
  }

  // Kapanan betiğin adresi Windows'un ayar ekranında yazılı kalmasın.
  static void Forget(Regex ours) {
    int flags;
    string current;
    if (!Read(null, out flags, out current) || (flags & Script) != 0 || !ours.IsMatch(current)) return;
    Option[] options = new Option[1];
    options[0].Id = ScriptUrl;
    options[0].Value.Text = Marshal.StringToHGlobalUni("");
    Exchange(true, null, options);
  }

  public static string Send(string pattern) {
    Tell();
    Regex ours = new Regex(pattern, RegexOptions.IgnoreCase);
    string url = Registry.GetValue(@"HKEY_CURRENT_USER\" + Settings, "AutoConfigURL", "") as string ?? "";
    if (ours.IsMatch(url)) return Add(url, ours) ? "VPN" : "";
    Remove(ours);
    Forget(ours);
    return "";
  }
}
'@
[ProxyNotice]::Send('${OURS.source}')`;

let noticeDue = false;
let noticing = null;
/** Adresimiz şu an bir VPN bağlantısının kaydında da duruyor mu? */
let vpnCarries = false;

/** Duyuruyu başlatır; dönen söz, bekleyen bütün duyurular bitince çözülür ve hiç reddedilmez. */
function announce() {
  noticeDue = true;
  noticing ??= (async () => {
    while (noticeDue) {
      await sleep(NOTICE_DELAY_MS);
      noticeDue = false;
      try {
        const encoded = Buffer.from(NOTICE_SCRIPT, 'utf16le').toString('base64');
        const output = await run('WindowsPowerShell\\v1.0\\powershell.exe', [
          '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded,
        ], NOTICE_TIMEOUT_MS);
        vpnCarries = output.includes('VPN');
      } catch (err) {
        const stderr = String(err.stderr || '').slice(0, 600);
        log.debug('system', `Proxy change could not be announced: ${err.message}`, { stderr });
      }
    }
    noticing = null;
  })();
  return noticing;
}

/** Süren duyurunun bitmesini bekler; program ondan önce kapanırsa duyuru yarıda kalır. */
const settled = () => Promise.race([noticing, sleep(NOTICE_WAIT_MS)]);

// ------------------------------------------------------------------ dış yüzey

let tail = Promise.resolve();

/**
 * İşleri sıraya koyar: üst üste binen açma ve kapama ardışık yürür, son çağrının
 * dediği kalır. Hata fırlatılmaz, sonuca yazılır.
 */
function inOrder(failure, work) {
  tail = tail.then(async () => {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const result = await work();
      return { ok: true, ms: elapsed(), ...result };
    } catch (err) {
      log.error('system', `${failure}: ${err.message}`);
      return { ok: false, ms: elapsed(), error: err.message };
    }
  });
  return tail;
}

const keyOf = (options) => options?.key || DEFAULT_KEY;

/** Bizden kalanı kaldırır, kullanıcının ayarını yerine koyar. */
async function release(values, options, activeUrl = null) {
  const key = keyOf(options);
  const file = backupFile(options);
  const backup = readBackup(file);
  const changed = await apply(key, values, undo(values, backup, activeUrl));
  if (values.AutoConfigURL !== activeUrl) removeBackup(file);

  if (key === DEFAULT_KEY && (changed || vpnCarries)) {
    const told = announce();
    // VPN kaydını yalnızca betik geri alabilir; program kapanırsa betik de yarıda kesilir.
    if (vpnCarries) await told;
  }
  return { changed, previous: Boolean(changed && (ownUrl(backup) || (backup?.enable && backup.server))) };
}

/**
 * PAC adresini kaydeder: { ok, ms, error? }
 *
 * Elle girilmiş bir proxy değerlerde kalır; PAC adresi durdukça önceliği yoktur.
 * Yinelenmesi zararsızdır; sonradan kurulan bir VPN de böyle kapsama girer.
 */
function enable(pacUrl, options) {
  return inOrder('PAC address could not be saved', async () => {
    if (!isOurs(pacUrl)) throw new Error('PAC address must look like http://127.0.0.1:<port>/<key>/<file>.pac');
    const key = keyOf(options);
    const file = backupFile(options);
    const values = await read(key);
    remember(file, values);

    const wanted = { AutoConfigURL: pacUrl };
    // PAC dosyasına ulaşılamazsa tarayıcı bu değerlere düşer; ölü adres orada kalmamalı.
    if (isLegacy(values?.ProxyServer, readBackup(file))) Object.assign(wanted, { ProxyEnable: 0, ProxyServer: null });
    await apply(key, values || {}, wanted);

    log.info('system', 'PAC address written to Windows');
    if (key === DEFAULT_KEY) announce();
  });
}

/** PAC adresini kaldırır: { ok, ms, restored: 'previous'|'none', error? } */
async function disable(options) {
  const result = await inOrder('PAC address could not be removed', async () => {
    const values = await read(keyOf(options));
    if (!values) return {};
    const { changed, previous } = await release(values, options);
    if (changed) log.info('system', `PAC address removed${previous ? ', previous proxy setting restored' : ''}`);
    return { restored: previous ? 'previous' : 'none' };
  });
  return { restored: 'none', ...result };
}

/**
 * Windows'ta şu an ne kayıtlı? `url` kime ait olursa olsun kayıtlı PAC adresidir.
 * `foreign` başkasına ait ayarlar, `legacy` eski sürümden kalan ve hâlâ açık yerel proxy.
 */
async function status(options) {
  let values = {};
  let backup = null;
  await inOrder('Proxy setting could not be read', async () => {
    values = (await read(keyOf(options))) || {};
    backup = readBackup(backupFile(options));
  });

  const url = values.AutoConfigURL || null;
  const server = (values.ProxyEnable && values.ProxyServer) || null;
  const ours = isOurs(url);
  const legacy = isLegacy(server, backup);
  const foreign = { autoConfigUrl: ours ? null : url, proxyServer: legacy ? null : server };
  return { ours, url, foreign: foreign.autoConfigUrl || foreign.proxyServer ? foreign : null, legacy };
}

/** `activeUrl` dışında kalmış adresimizi ya da eski sürümün yerel proxy'sini temizler: { cleaned } */
async function clearStale(activeUrl, options) {
  let cleaned = false;
  await inOrder('Leftover proxy setting could not be removed', async () => {
    const values = (await read(keyOf(options))) || {};
    const stale = isOurs(values.AutoConfigURL) && values.AutoConfigURL !== activeUrl;
    const legacy = values.ProxyEnable && isLegacy(values.ProxyServer, readBackup(backupFile(options)));
    if (!stale && !legacy) return;
    ({ changed: cleaned } = await release(values, options, activeUrl));
    if (cleaned) log.info('system', 'Leftover proxy setting removed');
  });
  return { cleaned };
}

module.exports = { enable, disable, status, clearStale, settled };
module.exports.__test = { parse, isOurs, isLoopbackServer, announce };
