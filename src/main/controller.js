'use strict';

const { EventEmitter } = require('node:events');
const { Resolver } = require('node:dns').promises;

const dnsServer = require('./dns/server');
const doh = require('./dns/doh');
const direct = require('./proxy/direct');
const outbound = require('./proxy/outbound');
const proxyServer = require('./proxy/server');
const socksServer = require('./proxy/socks');
const ca = require('./proxy/ca');
const sysproxy = require('./system/sysproxy');
const windows = require('./system/windows');
const firewall = require('./system/firewall');
const netwatch = require('./net/netwatch');
const certwatch = require('./net/certwatch');
const migrate = require('./core/migrate');
const store = require('./core/store');
const secrets = require('./core/secrets');
const history = require('./core/history');
const health = require('./net/health');
const policy = require('./rules/policy');
const schedule = require('./rules/schedule');
const log = require('./core/logger');
const { say } = require('./core/language');

/**
 * Açma ve kapama.
 *
 * Günlük kullanım yalnızca tarayıcının vekil adresini değiştirir; yönetici izni
 * gerekmez ve bir saniyeden kısa sürer. "Bütün programlar" kipi (bağdaştırıcının
 * DNS'i ve HTTP/3 kuralı) isteğe bağlıdır, izin ister ve arkadan tamamlanır; vekil
 * ayarına bakmayan programları da içeri alır (bkz. proxy/direct.js).
 *
 * Sıra: önce sunucular ayağa kalkar, sonra Windows onlara yönlendirilir.
 * Kapanışta tersi; arada bir adım aksasa da kalanlar yapılır.
 */

/** Windows ayarlarının hâlâ bizde olup olmadığına bakma aralığı. */
const WATCH_MS = 60_000;
/** Yeni bağlanılan ağın adresini ve çıkışını alması için tanınan süre. */
const SETTLE_MS = 2500;
/** "5 dakika duraklat" düğmesinin süresi. */
const PAUSE_MS = 5 * 60_000;

class Controller extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.active = false;
    this.busy = false;
    this.lastError = null;
    this.warnings = [];
    this.steps = {
      proxy: false, socks: false, systemProxy: false, dns: false, adapterDns: false, quicBlock: false,
    };
    this.pending = null;
    this.pacTimer = null;
    this.watchTimer = null;
    this.coverTimer = null;
    /** Duraklatıldıysa kendiliğinden açılacağı an. */
    this.pausedUntil = null;
    this.pauseTimer = null;
    /** Windows'un vekil ayarını başka bir program mı aldı? */
    this.displaced = false;
    /** "Bütün programlar" istendiği hâlde işlemiyorsa nedeni ('' bilinmiyor), işliyorsa null. */
    this.uncovered = null;
    this.covering = false;   // izin penceresi açıkken denetlenmez

    for (const server of [dnsServer, proxyServer, socksServer]) server.on('state', () => this._emitState());
    ca.on('trust', () => this._emitState());
    netwatch.on('changed', () => {
      outbound.reset().catch(() => {});
      this._checkSetting();
      clearTimeout(this.coverTimer);
      this.coverTimer = setTimeout(() => this._checkCover(true), SETTLE_MS);
    });
    store.on('changed', ({ reason }) => { if (reason === 'allowlist') this._refreshPac(); this._emitState(); });

    policy.register('schedule', (context) => schedule.evaluate(context));
  }

  // ------------------------------------------------------------- aç / kapat

  start() { return this._run(() => (this.active ? { ok: true } : this._start())); }

  stop() { return this._run(() => { this._endPause(); return this.active ? this._stop() : { ok: true }; }); }

  /** Korumayı kapatır, süre dolunca kendiliğinden açar. Arada elle açılır ya da kapatılırsa süre düşer. */
  pause(ms = PAUSE_MS) {
    return this._run(async () => {
      if (!this.active) return { ok: false, error: say('Turn it on first.', 'Önce açın.') };
      const result = await this._stop();
      this.pausedUntil = Date.now() + ms;
      this.pauseTimer = setTimeout(() => this.start(), ms);
      return result;
    });
  }

  _endPause() {
    clearTimeout(this.pauseTimer);
    this.pausedUntil = null;
  }

  toggle() { return this.active ? this.stop() : this.start(); }

  /** Üst üste gelen istekler sıraya girer; arada yarım kalmış durum oluşmaz. */
  _run(work) {
    const next = (this.pending || Promise.resolve()).then(async () => {
      this.busy = true;
      this._emitState();
      try {
        return await work();
      } catch (err) {
        log.error('control', err);
        this.lastError = err.message;
        return { ok: false, error: err.message };
      } finally {
        this.busy = false;
        this._emitState();
      }
    });
    this.pending = next;
    return next;
  }

  async _start() {
    const started = Date.now();
    const config = store.get();
    this._endPause();
    this.lastError = null;
    this.warnings = [];

    const proxy = await proxyServer.start();
    if (!proxy.ok) return this._abandon(proxy.error);
    this.steps.proxy = true;
    netwatch.start();

    const [socks, system] = await Promise.all([
      config.socks.enabled ? socksServer.start() : null,
      config.proxy.autoConfigureSystem ? sysproxy.enable(proxyServer.pacUrl()) : null,
      ca.verifyInstalled().catch((err) => log.warn('certificate', err.message)),
    ]);
    if (system && !system.ok) return this._abandon(say(`Windows did not accept the proxy setting: ${system.error}`, `Windows ara sunucu ayarını kabul etmedi: ${system.error}`));
    this.steps.systemProxy = Boolean(system);
    if (socks?.ok) this.steps.socks = true;
    else if (socks) this.warnings.push(say(`The SOCKS5 port for other programs could not be opened: ${socks.error}`, `Öteki programlar için SOCKS5 bağlantı noktası açılamadı: ${socks.error}`));

    this.active = true;
    this.displaced = false;
    this.watchTimer = setInterval(() => { this._checkSetting(); this._checkCover(); }, WATCH_MS);
    this.watchTimer.unref();
    history.markProtection(true);
    log.info('control', `Turned on in ${Date.now() - started} ms`);

    // İzin penceresi kullanıcıyı bekletmesin; tarayıcı koruması zaten çalışıyor.
    if (config.network.manageAdapterDns || config.proxy.blockQuic) {
      this.pending = Promise.resolve(this.pending).then(() => this._coverAllPrograms());
    }
    return { ok: true, ms: Date.now() - started, warnings: this.warnings };
  }

  async _abandon(error) {
    this.lastError = error;
    await this._releaseServers();
    return { ok: false, error };
  }

  async _stop() {
    const started = Date.now();
    const warnings = [];
    clearInterval(this.watchTimer);
    this.displaced = false;

    if (this.steps.systemProxy) {
      const result = await sysproxy.disable();
      if (result.ok) this.steps.systemProxy = false;
      else warnings.push(say(`The Windows proxy setting could not be restored: ${result.error}`, `Windows ara sunucu ayarı geri alınamadı: ${result.error}`));
    }
    this.warnings = warnings;
    // Bunlar uyarı olarak değil, geri alma düğmesiyle gösterilir (bkz. stranded).
    const kept = await this._uncoverAllPrograms();
    await this._releaseServers();

    this.active = false;
    history.markProtection(false);
    log.info('control', `Turned off in ${Date.now() - started} ms`);
    return { ok: true, ms: Date.now() - started, warnings: [...warnings, ...kept] };
  }

  async _releaseServers() {
    netwatch.stop();
    direct.stop();
    await Promise.all([socksServer.stop(), proxyServer.stop()]);
    this.steps.socks = false;
    this.steps.proxy = false;
    // Bağdaştırıcı hâlâ bizi gösteriyorsa çözümleyici kapatılmaz; internet kesilirdi.
    if (this.steps.dns && !this.steps.adapterDns) {
      await dnsServer.stop();
      this.steps.dns = false;
    }
  }

  /** Port gibi sunucuyu ilgilendiren bir ayar değişince. */
  applyServerSettings() {
    if (!this.active) return Promise.resolve({ ok: true });
    return this._run(async () => { await this._stop(); return this._start(); });
  }

  /** İzin listesi betiğin içindedir; değişince tarayıcı yeni adresle yeniden okur. */
  _refreshPac() {
    if (!this.steps.systemProxy || this.pacTimer) return;
    this.pacTimer = setTimeout(() => {
      this.pacTimer = null;
      if (!this.steps.systemProxy) return;
      sysproxy.enable(proxyServer.bumpPac())
        .then((result) => { if (!result.ok) log.warn('control', `Proxy script could not be refreshed: ${result.error}`); });
    }, 400);
  }

  /**
   * VPN ya da güvenlik yazılımları vekil ayarını kendilerine çevirebilir. Program
   * açık görünür ama hiçbir şey ondan geçmez; bu durum kullanıcıya söylenir.
   */
  async _checkSetting() {
    if (!this.steps.systemProxy || this.busy || this.pacTimer) return;
    const { url } = await sysproxy.status();
    if (!this.steps.systemProxy || this.busy || this.pacTimer) return;
    const displaced = url !== proxyServer.pacUrl();
    if (displaced === this.displaced) return;
    this.displaced = displaced;
    if (displaced) log.warn('control', 'Another program changed the Windows proxy setting');
    this._emitState();
  }

  /** Vekil ayarını yeniden bize çevirir. */
  reclaim() {
    return this._run(async () => {
      if (!this.active) return { ok: false, error: say('Turn it on first.', 'Önce açın.') };
      const result = await sysproxy.enable(proxyServer.pacUrl());
      if (result.ok) { this.steps.systemProxy = true; this.displaced = false; }
      return result;
    });
  }

  // -------------------------------------------------- bütün programlar (izinli)

  /** Bağdaştırıcının DNS'ini bize çevirir ve istenmişse HTTP/3'ü keser; ikisi tek izinle yapılır. */
  async _coverAllPrograms() {
    if (!this.active) return;
    this.covering = true;
    try { await this._cover(store.get()); } finally { this.covering = false; }
    this._emitState();
  }

  async _cover(config) {
    const wantsDns = config.network.manageAdapterDns && (!this.steps.adapterDns || this.uncovered !== null);
    const wantsRule = config.proxy.blockQuic && !this.steps.quicBlock;

    if (wantsDns) this.uncovered = await this._redirectDns(config.network.targetAdapter, wantsRule ? firewall.ADD : '');
    // DNS yönlenmediyse kuralın tek başına yararı yoktur; izin de yeniden istenmez.
    if (wantsRule && (!wantsDns || this.steps.adapterDns)) {
      const result = await firewall.enable();
      if (result.ok) this.steps.quicBlock = true;
      else this.warnings.push(say(`The HTTP/3 rule could not be added: ${result.error}`, `HTTP/3 kuralı eklenemedi: ${result.error}`));
    }
  }

  /** @returns {Promise<string|null>} programlar kapsanamadıysa nedeni */
  async _redirectDns(adapterName, also) {
    const server = await dnsServer.start();
    if (!server.ok) return say(`The local DNS server could not be started: ${server.error}`, `Yerel DNS sunucusu açılamadı: ${server.error}`);
    this.steps.dns = true;
    const entry = await direct.start();
    if (!entry.ok) this.warnings.push(say(`Programs that ignore the proxy setting may not get past a block: ${entry.error}.`, `Ara sunucu ayarına bakmayan programlar engeli geçemeyebilir: ${entry.error}.`));
    const result = await windows.redirectDns(adapterName, also);
    if (!result.ok) return say(`Other programs could not be covered: ${result.error}`, `Öteki programlar kapsanamadı: ${result.error}`);
    this.steps.adapterDns = true;
    return await dnsServer.isAsked() ? null : say('Windows still asks another DNS server. A VPN, or a DNS address set by hand for this network, may be the reason.', 'Windows adları hâlâ başka bir DNS sunucusuna soruyor. Nedeni bir VPN ya da bu ağ için elle yazılmış bir DNS adresi olabilir.');
  }

  /** Ağ değişince ya da bir VPN kendi DNS'ini koyunca Windows bize sormaz olur; kullanıcıya söylenir. */
  async _checkCover(changed = false) {
    const applies = () => this.active && !this.busy && !this.covering && this.steps.dns && store.get().network.manageAdapterDns && netwatch.isOnline();
    if (!applies()) return;
    const covered = await dnsServer.isAsked() && !(changed && await windows.hasUncovered(store.get().network.targetAdapter));
    if (!applies()) return;
    const uncovered = covered ? null : (!changed && this.uncovered) || '';
    if (uncovered === this.uncovered) return;
    this.uncovered = uncovered;
    if (!covered) log.warn('control', 'Windows no longer asks this PC for addresses');
    this._emitState();
  }

  /** Geri alma görevi izin istemez; görev yoksa Windows sorar. */
  async _uncoverAllPrograms() {
    this.uncovered = null;
    const problems = [];
    let refused = null;
    if (this.steps.adapterDns || this.steps.quicBlock) await windows.runUndo();
    if (this.steps.adapterDns || this.steps.dns) {
      const result = await windows.restoreDns();
      if (result.ok) { this.steps.adapterDns = false; this.leftovers = { ...this.leftovers, dns: false }; }
      else { this.steps.adapterDns = true; problems.push(say(`The DNS setting could not be restored: ${result.error}`, `DNS ayarı geri alınamadı: ${result.error}`)); }
      if (result.cancelled) refused = result;
    }
    if (this.steps.quicBlock) {
      const result = refused || await firewall.disable();
      if (result.ok) { this.steps.quicBlock = false; this.leftovers = { ...this.leftovers, quicRule: false }; }
      else problems.push(say(`The HTTP/3 rule could not be removed: ${result.error}`, `HTTP/3 kuralı kaldırılamadı: ${result.error}`));
    }
    return problems;
  }

  /** Ayar ekranından açılıp kapatıldığında. */
  setAllPrograms(enabled) {
    store.patch({ network: { manageAdapterDns: Boolean(enabled) }, proxy: { blockQuic: Boolean(enabled) } }, 'settings');
    if (!this.active) return Promise.resolve({ ok: true });
    return this._run(async () => {
      this.warnings = [];
      if (enabled) await this._coverAllPrograms();
      else this.warnings = await this._uncoverAllPrograms();
      if (this.steps.dns && !this.steps.adapterDns) { direct.stop(); await dnsServer.stop(); this.steps.dns = false; }
      const ok = enabled ? this.steps.adapterDns : !this.steps.adapterDns;
      const error = ok ? undefined : this.uncovered || this.warnings[0];
      if (enabled && !ok) {
        this.uncovered = null;
        store.patch({ network: { manageAdapterDns: false }, proxy: { blockQuic: false } }, 'settings');
      }
      return { ok, error };
    });
  }

  // ------------------------------------------------------ açılış ve kapanış

  /** Uygulama kapanırken: Windows ayarları her durumda geri alınır. */
  async shutdown() {
    health.stop();
    await Promise.race([this.pending, wait(10_000)]);
    this._endPause();
    if (this.active || Object.values(this.steps).some(Boolean)) {
      await this._stop().catch((err) => log.error('control', err));
    }
    outbound.close();
    doh.close();
  }

  /**
   * Önceki oturum düzgün kapanmadıysa geride kalanlar sormadan temizlenir. Geri alma
   * görevi yoksa DNS ve güvenlik duvarı izin ister; o zaman kullanıcıya bildirilir.
   */
  async cleanStart() {
    const [stale, left] = await Promise.all([sysproxy.clearStale(null), findLeftovers(), this.checkOld()]);
    if (stale.cleaned) log.info('control', 'Removed a proxy setting left by the previous session');
    this.leftovers = left;
    if (left.dns || left.quicRule) {
      log.warn('control', 'Found network settings left by the previous session', left);
      if (await windows.runUndo()) this.leftovers = await findLeftovers();
    }
    this._emitState();
    return this.leftovers;
  }

  /**
   * Artık kimsenin kullanmadığı ama yerinde duran ağ ayarları: çökmüş bir oturumdan
   * kalanlar ya da kapanırken izin verilmediği için geri alınamayanlar.
   */
  stranded() {
    const left = (step, leftover) => !(this.active && this.steps[step]) && Boolean(this.steps[step] || leftover);
    return { dns: left('adapterDns', this.leftovers?.dns), quicRule: left('quicBlock', this.leftovers?.quicRule) };
  }

  cleanLeftovers() {
    return this._run(async () => {
      const left = this.stranded();
      const problems = [];
      let refused = false;
      await windows.runUndo();
      if (left.dns) {
        const result = await windows.restoreDns();
        if (!result.ok) problems.push(result.error);
        refused = Boolean(result.cancelled);
      }
      if (left.quicRule && !refused) {
        const result = await firewall.disable();
        if (!result.ok) problems.push(result.error);
      }
      this.leftovers = await findLeftovers();
      if (!this.active && !problems.length) {
        Object.assign(this.steps, { adapterDns: false, quicBlock: false });
        await this._releaseServers();
      }
      return { ok: !problems.length, error: problems.join(' ') || undefined };
    });
  }

  /** "Geçit" adlı eski sürümden kalanlar (bkz. core/migrate.js). */
  async checkOld() {
    this.old = await migrate.leftovers();
    this._emitState();
  }

  async removeOldCertificate() {
    const result = await migrate.removeOldCertificate();
    await this.checkOld();
    return result;
  }

  /**
   * Program kaldırılırken: Windows'ta değiştirilen her şey geri alınır. Kullanıcı
   * sertifikanın silinmesine izin vermese bile özel anahtar yok edilir; anahtarı
   * olmayan sertifikayla kimse bir şey yapamaz.
   */
  async removeTraces() {
    await windows.runUndo();
    await this.cleanStart();
    if (this.leftovers.dns || this.leftovers.quicRule) await this.cleanLeftovers();
    await ca.removeFromStore();
    ca.forget();
  }

  // ------------------------------------------------------------------- durum

  /**
   * "Çalışıyor görünüyor ama işe yaramıyor" durumları. Sağlıklı kurulumda boştur;
   * her not yalnızca gerçekten etkisiz kalan bir şey varken çıkar.
   */
  notes() {
    const config = store.get();
    const notes = [];
    const wantsFilter = config.sites.some((site) => site.enabled && site.adblock.enabled);

    if (Object.values(this.stranded()).some(Boolean)) notes.push({ id: 'leftovers', level: 'warn' });
    // Eski sürüm çalışırken sertifikasına hâlâ ihtiyacı vardır.
    if (this.old?.running) notes.push({ id: 'old-running', level: 'warn' });
    else if (this.old?.certificate) notes.push({ id: 'old-certificate', level: 'info' });
    if (this.displaced) notes.push({ id: 'proxy-taken', level: 'warn' });
    if (this.uncovered !== null) notes.push({ id: 'uncovered', level: 'warn', detail: this.uncovered || undefined });
    if (wantsFilter && this.active && !ca.trusted) notes.push({ id: 'certificate', level: 'warn' });
    if (this.active && !config.proxy.autoConfigureSystem) notes.push({ id: 'manual-proxy', level: 'info' });
    if (wantsFilter && !config.useFilterLists) notes.push({ id: 'lists-off', level: 'info' });
    if (config.upstreams.some((item) => item.password) && !secrets.available()) notes.push({ id: 'plain-password', level: 'warn' });
    for (const finding of certwatch.findings()) {
      notes.push({ id: 'certificate-finding', level: 'warn', host: finding.host, kind: finding.kind, detail: certwatch.explain(finding) });
    }
    for (const text of this.warnings) notes.push({ id: 'warning', level: 'warn', detail: text });
    return notes;
  }

  status() {
    return {
      active: this.active,
      busy: this.busy,
      pausedUntil: this.pausedUntil,
      lastError: this.lastError,
      steps: { ...this.steps },
      leftovers: this.stranded(),
      proxy: proxyServer.status(),
      socks: socksServer.status(),
      dns: { ...dnsServer.status(), providers: doh.status() },
      ca: ca.info(),
      notes: this.notes(),
    };
  }

  _emitState() {
    this.emit('state', this.status());
  }
}

/**
 * DNS bu bilgisayarı gösteriyor ama yanıtlayan yoksa internet çalışmaz: çökmüş bir
 * oturumdan kalmıştır. Yanıtlayan varsa kullanıcının kendi çözümleyicisidir.
 */
async function strandedDns() {
  if (!await windows.isDnsRedirected()) return false;
  if (Object.keys(windows.readBackup()).length) return true;
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  resolver.setServers(['127.0.0.1']);
  return resolver.resolve4('example.com').then(() => false, (err) => ['ETIMEOUT', 'ECONNREFUSED'].includes(err.code));
}

async function findLeftovers() {
  const [dns, rule] = await Promise.all([strandedDns(), firewall.status()]);
  return { dns, quicRule: Boolean(rule.exists) };
}

function wait(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

module.exports = new Controller();
