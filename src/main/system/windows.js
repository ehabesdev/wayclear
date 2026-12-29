'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const paths = require('../core/paths');
const store = require('../core/store');
const { ID, NAME } = require('../core/product');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Yönetici izni isteyen Windows ayarları ("Bütün programlar" kipi).
 *
 * Tarayıcının vekil ayarı burada değildir, o izin gerektirmez (sysproxy.js).
 * Bağdaştırıcının özgün DNS'i değiştirilmeden önce diske yazılır. Durum kayıt
 * defterinden okunur: PowerShell açılışı saniyeler sürüyor.
 */

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** Türkçe Windows konsolu 857 kod sayfasıyla yazar; zorlanmazsa adlar bozuk gelir. */
const UTF8_OUTPUT = 'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }\n';

const INTERFACES = {
  4: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces',
  6: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters\\Interfaces',
};

function run(file, args, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || stdout || err.message).trim()));
      else resolve(String(stdout));
    });
  });
}

const runPowerShell = (script, timeout = 60_000) => run(POWERSHELL, [...PS_ARGS, '-Command', UTF8_OUTPUT + script], timeout);

const reg = (args, timeout) => run(path.join(SYSTEM32, 'reg.exe'), args, timeout);

/** PowerShell'in tek tırnaklı dizesinde tırnak, ikilenerek yazılır. */
function escapePs(value) {
  return String(value ?? '').replace(/'/g, "''");
}

// ----------------------------------------------------------------- yönetici izni

let elevated = null;
let mayAsk = true;

/** Windows kapanırken izin penceresi açılmaz. */
function stopAsking() { mayAsk = false; }

async function isElevated() {
  if (elevated === null) {
    // Yükseltilmiş süreçlerin bütünlük düzeyi; kimliği Windows'un dilinden bağımsız.
    const groups = await run(path.join(SYSTEM32, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh']).catch(() => '');
    elevated = /S-1-16-(12288|16384)\b/.test(groups);
  }
  return elevated;
}

/**
 * Betiği yönetici hakkıyla çalıştırır; gerekiyorsa Windows izin penceresi çıkar.
 *
 * Betik komut satırında, sonuç adlandırılmış boruyla taşınır. Diskte dosya
 * bırakılmaz: izin penceresi beklerken başka bir program onu değiştirebilirdi.
 */
async function runElevated(body, description) {
  if (!mayAsk) return { ok: false, cancelled: true, error: say('Windows is shutting down.', 'Windows kapanıyor.') };
  const pipe = `${ID}-${crypto.randomBytes(16).toString('hex')}`;
  const report = await openReport(pipe);
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'
$result = 'OK'
try {
${body}
} catch { $result = 'FAIL:' + $_.Exception.Message }
try {
  $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipe}', [System.IO.Pipes.PipeDirection]::InOut)
  $pipe.Connect(5000)
  $data = [System.Text.Encoding]::UTF8.GetBytes($result)
  $pipe.Write($data, 0, $data.Length)
  $pipe.WaitForPipeDrain()
  $pipe.Dispose()
} catch { }
if ($result -eq 'OK') { exit 0 } else { exit 1 }`, 'utf16le').toString('base64');

  try {
    if (await isElevated()) {
      await run(POWERSHELL, [...PS_ARGS, '-EncodedCommand', encoded], 120_000).catch(() => {});
      return outcome(await report.text());
    }

    log.info('system', `Asking for administrator permission: ${description}`);
    const launched = await runPowerShell(`$ErrorActionPreference = 'Stop'
try {
  $p = Start-Process -FilePath '${escapePs(POWERSHELL)}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '${PS_ARGS.join(' ')} -EncodedCommand ${encoded}'
  Write-Output ('EXIT:' + $p.ExitCode)
} catch {
  $code = 0
  for ($e = $_.Exception; $e; $e = $e.InnerException) { if ($e.NativeErrorCode) { $code = $e.NativeErrorCode; break } }
  Write-Output ('NOTSTARTED:' + $code + ':' + $_.Exception.Message)
}`, 150_000);

    const failure = launched.match(/NOTSTARTED:(\d+):(.*)/);
    if (failure) {
      const cancelled = Number(failure[1]) === 1223;   // ERROR_CANCELLED
      return { ok: false, cancelled, error: cancelled ? say('Administrator permission was not given.', 'Yönetici izni verilmedi.') : failure[2].trim() };
    }
    return outcome(await report.text(), launched);
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    report.close();
  }
}

function outcome(text, launched = '') {
  if (text === 'OK') return { ok: true };
  if (text.startsWith('FAIL:')) return { ok: false, error: text.slice(5).trim() || say('Unknown error.', 'Bilinmeyen hata.') };
  if (/EXIT:0\b/.test(launched)) return { ok: true };
  return { ok: false, error: say('Windows did not finish the change.', 'Windows değişikliği tamamlamadı.') };
}

/** Yükseltilmiş betiğin sonucunu bekleyen tek kullanımlık boru. */
function openReport(name) {
  let received = '';
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => finish());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(`\\\\.\\pipe\\${name}`, () => resolve({
      // Süreç bittiğinde veri çoktan gelmiştir; gelmediyse beklenmez.
      async text() {
        await Promise.race([done, new Promise((r) => { setTimeout(r, 500); })]);
        return received.trim();
      },
      close() { server.close(); },
    }));
  });
}

// ------------------------------------------------------------------ bağdaştırıcı

/** Bağlı ağ bağdaştırıcıları; `hasGateway` internete çıkanı gösterir. */
async function listAdapters() {
  const script = `$adapters = @(Get-NetAdapter -IncludeHidden -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | ForEach-Object {
  $route = Get-NetRoute -InterfaceIndex $_.ifIndex -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue
  $dns = Get-DnsClientServerAddress -InterfaceIndex $_.ifIndex -ErrorAction SilentlyContinue
  [pscustomobject]@{
    name = $_.Name; description = $_.InterfaceDescription; index = $_.ifIndex; guid = [string]$_.InterfaceGuid
    virtual = [bool]$_.Virtual; hasGateway = [bool]$route; dns = @($dns.ServerAddresses | Where-Object { $_ })
  }
})
ConvertTo-Json -InputObject $adapters -Depth 4 -Compress`;
  try {
    const list = JSON.parse(await runPowerShell(script) || '[]');
    return (Array.isArray(list) ? list : [list]).map((item) => ({ ...item, dns: [].concat(item.dns || []) }));
  } catch (err) {
    log.error('system', `Network adapters could not be listed: ${err.message}`);
    return [];
  }
}

/** Elle yazılmış DNS adresleri: GUID → { 4: [...], 6: [...] }. Boşsa adres otomatiktir. */
async function staticServers() {
  const found = new Map();
  await Promise.all([4, 6].map(async (family) => {
    const output = await reg(['query', INTERFACES[family], '/s', '/v', 'NameServer']).catch(() => '');
    let guid = null;
    for (const line of output.split(/\r?\n/)) {
      // Alt anahtarlar daha önce bağlanılmış Wi-Fi ağlarının kaydıdır, geçerli ayar değildir.
      if (/^HKEY_/.test(line)) guid = line.match(/\\Interfaces\\(\{[0-9a-f-]+\})\s*$/i)?.[1].toLowerCase() || null;
      const value = guid && line.match(/^\s+NameServer\s+REG_SZ\s+(\S.*)$/)?.[1];
      if (!value) continue;
      if (!found.has(guid)) found.set(guid, { 4: [], 6: [] });
      found.get(guid)[family] = value.split(/[\s,]+/).filter(Boolean);
    }
  }));
  return found;
}

const isLoopback = (ip) => /^127\./.test(ip) || ip === '::1';

/** DNS'i bu bilgisayarı gösteren bağdaştırıcıların GUID'leri; bağlı olmayanlar dahil. */
async function redirectedAdapters() {
  return [...await staticServers()]
    .filter(([, servers]) => [...servers[4], ...servers[6]].some(isLoopback))
    .map(([guid]) => guid);
}

async function isDnsRedirected() {
  return (await redirectedAdapters()).length > 0;
}

/** Kullanıcının seçtiği bağdaştırıcı; seçmediyse internete çıkanların hepsi. */
const targetsOf = (adapters, adapterName) => adapters.filter((a) => (adapterName ? a.name === adapterName : a.hasGateway));

/** İnternete çıktığı hâlde DNS'i bizi göstermeyen ağ var mı? Başka bir ağa geçilince olur. */
async function hasUncovered(adapterName) {
  const redirected = await redirectedAdapters();
  return targetsOf(await listAdapters(), adapterName).some((a) => !redirected.includes(a.guid.toLowerCase()));
}

/**
 * İnternete çıkan bağdaştırıcıların DNS'ini yerel sunucumuza çevirir.
 * Birden çok olabilir: dizüstü yuvaya takılınca çıkış Wi-Fi'den kabloya geçer.
 * `also`, aynı izinle çalışacak ek betiktir; kullanıcıya bir kez sorulur.
 * Geri alma görevi kaydedilemezse hiçbir şey değişmez.
 */
async function redirectDns(adapterName, also = '') {
  const targets = targetsOf(await listAdapters(), adapterName);
  if (!targets.length) {
    return {
      ok: false,
      error: adapterName
        ? say(`There is no connected network named "${adapterName}".`, `"${adapterName}" adında bağlı bir ağ yok.`)
        : say('No network with internet access was found.', 'İnternete çıkan bir ağ bulunamadı.'),
    };
  }

  const before = await staticServers();
  clearUnusedBackups(new Set(await redirectedAdapters()));
  for (const adapter of targets) rememberOriginal(adapter, before.get(adapter.guid.toLowerCase()));

  const host = escapePs(store.get().dns.listenHost || '127.0.0.1');
  const names = targets.map((a) => a.name).join(', ');
  // IPv6 çözümleyicisi de çevrilir; yoksa Windows onu yeğler. IPv6 kapalıysa yalnız IPv4 yazılır.
  const result = await runElevated(`${await undoTask()}
${targets.map(({ index }) => `  try { Set-DnsClientServerAddress -InterfaceIndex ${Number(index)} -ServerAddresses ('${host}','::1') -ErrorAction Stop }
  catch { Set-DnsClientServerAddress -InterfaceIndex ${Number(index)} -ServerAddresses ('${host}') -ErrorAction Stop }`).join('\n')}
  Clear-DnsClientCache
${also}`, `DNS of "${names}"`);

  // Betiğin sözüne değil, yazılan ayara bakılır.
  const now = new Set(await redirectedAdapters());
  const done = targets.filter((a) => now.has(a.guid.toLowerCase()));
  if (done.length) {
    log.info('system', `DNS redirected: ${done.map((a) => a.name).join(', ')}`);
    return { ok: true, adapters: done.map((a) => a.name) };
  }
  if (!result.cancelled) await runUndo();
  clearUnusedBackups(now);
  return { ok: false, cancelled: result.cancelled, error: result.error || say('Windows did not keep the setting.', 'Windows ayarı kaydetmedi.') };
}

// ------------------------------------------------------------------- geri dönüş

/**
 * DNS bu bilgisayarı gösterirken Windows kapanır ya da program ölürse internetsiz
 * kalınır; o sırada izin de istenemez. Bu yüzden ayarlar değişmeden önce, aynı izinle,
 * hepsini geri alan bir görev kaydedilir. Görev Windows ve oturum açılırken
 * kendiliğinden, kapatırken programın isteğiyle çalışır; işi bitince kendini siler.
 */

/** Görev açılıp işini bitirene kadar tanınan süre. */
const UNDO_MS = 25_000;

/**
 * DNS'i ve HTTP/3 kuralını geri alan betik: yedeği olan bağdaştırıcı özgün adreslerine,
 * olmayan otomatiğe döner. Takılı olmayanın ayarı kayıt defterinden düzeltilir, yoksa
 * yeniden takıldığında internetsiz kalırdı. Görevin komutu da budur: tek satırdır,
 * çift tırnak içermez.
 */
function undoScript() {
  const saved = Object.values(readBackup()).map(({ guid, v4, v6 }) => `'${escapePs(guid)}' = '${[...v4, ...v6].filter((ip) => net.isIP(ip)).join(',')}'`);
  return [
    "$ErrorActionPreference = 'Continue'",
    `$saved = @{ ${saved.join('; ')} }`,
    // Alt anahtarlar Wi-Fi ağlarının saklı kaydıdır; adresimiz o ağa dönülünce geri gelirdi.
    "function Find-Ours { foreach ($kind in 'Tcpip', 'Tcpip6') { Get-ChildItem ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\' + $kind + '\\Parameters\\Interfaces') -Recurse | Where-Object { [string]$_.GetValue('NameServer') -match '(^|[ ,])(127\\.|::1)' } } }",
    "function Get-Saved($guid) { ([string]$saved[$guid]).Split(',') | Where-Object { $_ } }",
    '$ours = @(Find-Ours | ForEach-Object { $_.PSChildName })',
    // Windows açılırken ağ hizmeti geç hazır olabilir.
    'for ($i = 0; -not ($cards = @(Get-NetAdapter -IncludeHidden -ErrorAction Ignore)) -and $i -lt 30; $i++) { Start-Sleep 1 }',
    `foreach ($card in @($cards | Where-Object { $ours -contains $_.InterfaceGuid })) { ${[
      'Set-DnsClientServerAddress -InterfaceIndex $card.ifIndex -ResetServerAddresses',
      '$old = @(Get-Saved $card.InterfaceGuid)',
      'if ($old) { Set-DnsClientServerAddress -InterfaceIndex $card.ifIndex -ServerAddresses $old }',
    ].join('; ')} }`,
    `foreach ($key in @(Find-Ours)) { ${[
      "$six = $key.Name -match 'Tcpip6'",
      "$old = @(Get-Saved $key.PSChildName | Where-Object { $_.Contains(':') -eq $six })",
      "Set-ItemProperty -LiteralPath $key.PSPath -Name NameServer -Value ($old -join ',')",
    ].join('; ')} }`,
    'Clear-DnsClientCache',
    ...require('./firewall').REMOVE,
    // Yalnızca bağdaştırıcılar internetsiz bırakır; saklı bir ağ kaydı düzelmese de görev biter.
    `if (Find-Ours | Where-Object { $_.PSChildName -like '{*' }) { if ($Error) { throw $Error[0] } } else { schtasks.exe /delete /tn '${NAME}' /f }`,
  ].join('; ');
}

/** Geri alma görevini kaydeden betik; izinli betiğin ilk işidir. */
async function undoTask() {
  const user = (await run(path.join(SYSTEM32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'])).match(/S-1-[\d-]+/)[0];
  const text = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const task = `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Author>${NAME}</Author><Description>Restores the DNS setting and removes the HTTP/3 rule if ${NAME} was closed without doing so.</Description></RegistrationInfo>
<Triggers><BootTrigger/><LogonTrigger/></Triggers>
<Principals><Principal id="Author"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
<Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT5M</ExecutionTimeLimit><Priority>4</Priority></Settings>
<Actions><Exec><Command>${text(POWERSHELL)}</Command><Arguments>-NoProfile -NonInteractive -Command "${text(undoScript())}"</Arguments></Exec></Actions>
</Task>`;
  // Kullanıcı görevi yalnızca okuyup çalıştırabilir; içeriğini yönetici değiştirebilir.
  return `  $tasks = New-Object -ComObject Schedule.Service
  $tasks.Connect()
  $null = $tasks.GetFolder('\\').RegisterTask('${NAME}', '${escapePs(task)}', 6, 'S-1-5-18', $null, 5, 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;${user})')`;
}

/** Görevi çalıştırır; izin sorulmaz. @returns {Promise<boolean>} görev vardı ve işini bitirdi */
async function runUndo() {
  const task = (verb) => run(path.join(SYSTEM32, 'schtasks.exe'), [verb, '/tn', NAME]).then(() => true, () => false);
  if (!await task('/run')) return false;
  const limit = Date.now() + UNDO_MS;
  while (await task('/query')) {
    if (Date.now() > limit) { log.warn('system', 'The undo task did not finish'); return false; }
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  log.info('system', 'Network settings restored');
  return true;
}

/** Görev yoksa ya da işini bitiremediyse aynı betik izin istenerek çalıştırılır. */
async function restoreDns() {
  if (!await isDnsRedirected()) { clearUnusedBackups(new Set()); return { ok: true }; }
  const result = await runElevated(undoScript(), 'restoring DNS');
  const remaining = new Set(await redirectedAdapters());
  clearUnusedBackups(remaining);
  if (!remaining.size) { log.info('system', 'DNS restored'); return { ok: true }; }
  return { ok: false, cancelled: result.cancelled, error: result.error || say('One network still points to this PC.', 'Bir ağ hâlâ bu bilgisayarı gösteriyor.') };
}

// ------------------------------------------------------------------------- yedek

/** GUID → { name, v4, v6, savedAt }. Boş liste "otomatikti" demektir. */
function readBackup() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(paths.networkBackupFile(), 'utf8')); } catch { return {}; }

  const entries = raw.adapters ? Object.values(raw.adapters) : [raw];
  const backup = {};
  for (const entry of entries) {
    const guid = String(entry.guid || '').toLowerCase();
    if (!guid) continue;
    backup[guid] = 'v4' in entry ? entry : {   // 0.1 biçimi
      guid,
      name: entry.adapter,
      v4: entry.wasAutomatic ? [] : entry.previousDns || [],
      v6: entry.wasAutomaticV6 ? [] : entry.previousDnsV6 || [],
      savedAt: entry.savedAt,
    };
  }
  return backup;
}

function writeBackup(backup) {
  const file = paths.networkBackupFile();
  if (!Object.keys(backup).length) { fs.rmSync(file, { force: true }); return; }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ adapters: backup }, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

/** Var olan kaydın üstüne yazılmaz; ikinci yönlendirmede "özgün" diye kendimizi kaydederdik. */
function rememberOriginal(adapter, servers = { 4: [], 6: [] }) {
  const backup = readBackup();
  const guid = adapter.guid.toLowerCase();
  if (backup[guid]) return;
  backup[guid] = {
    guid,
    name: adapter.name,
    v4: servers[4].filter((ip) => !isLoopback(ip)),
    v6: servers[6].filter((ip) => !isLoopback(ip)),
    savedAt: Date.now(),
  };
  writeBackup(backup);
}

/** Artık bizi göstermeyen bağdaştırıcıların kaydı gereksizdir. */
function clearUnusedBackups(redirected) {
  const backup = readBackup();
  writeBackup(Object.fromEntries(Object.entries(backup).filter(([guid]) => redirected.has(guid))));
}

module.exports = { stopAsking, runElevated, reg, escapePs, redirectDns, restoreDns, runUndo, isDnsRedirected, hasUncovered, readBackup };
module.exports.__test = {
  staticServers, rememberOriginal, writeBackup, clearUnusedBackups, undoScript, undoTask,
  pretendElevated: (value) => { elevated = value; },
};
