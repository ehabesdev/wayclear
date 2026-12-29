'use strict';

const http = require('node:http');
const http2 = require('node:http2');
const crypto = require('node:crypto');
const { pipeline, Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const ca = require('./ca');
const html = require('./html');
const pac = require('./pac');
const pages = require('./pages');
const pagescript = require('./pagescript');
const outbound = require('./outbound');
const tunnel = require('./tunnel');
const eventlog = require('./eventlog');
const upstream = require('./upstream');
const rules = require('../rules/engine');
const blocker = require('../rules/blocker');
const policy = require('../rules/policy');
const moves = require('../net/moves');
const sitecheck = require('../net/sitecheck');
const language = require('../core/language');

const { say } = language;
const { NAME, ID } = require('../core/product');
const { SideStore } = require('../core/sidestore');
const history = require('../core/history');
const store = require('../core/store');
const log = require('../core/logger');

/**
 * Yerel vekil sunucusu. Gelen her bağlantı iki yoldan birine gider:
 *
 *   ham tünel   Varsayılan. Baytlar olduğu gibi akar, sertifikaya dokunulmaz.
 *               Engel aşma burada, bağlantının ilk iletisinde çalışır.
 *
 *   süzme       Yalnızca reklam filtresi açık siteler, onların içine gömülü
 *               oynatıcılar ve bu sayfalar açıkken istenen reklam sunucuları.
 *               TLS burada sonlanır, sayfaya betik yerleştirilir.
 *
 * Kök sertifika kurulu değilse süzme hiç yapılmaz; siteler reklamlı ama açılır.
 */

/** Sayfadan bu süre ses çıkmazsa kapanmış sayılır (arka plan sekmesi dakikada bir seslenir). */
const PAGE_TTL_MS = 150_000;
const FRAME_TTL_MS = 60 * 60_000;
const PASS_TTL_MS = 10 * 60_000;
const MAX_MESSAGE = 512 * 1024;
const PORT_TRIES = 20;
/** Sertifikayı reddeden program bu süre sonra yeniden denenir; her retle süre altı katına çıkar. */
const STRANGER_MS = 60_000;
const STRANGER_MAX_MS = 12 * 60 * 60_000;

const EMPTY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const TYPES = {
  document: 'main_frame', iframe: 'sub_frame', frame: 'sub_frame', fencedframe: 'sub_frame',
  script: 'script', worker: 'script', sharedworker: 'script', serviceworker: 'script',
  style: 'stylesheet', xslt: 'stylesheet', image: 'image', font: 'font',
  audio: 'media', video: 'media', track: 'media', object: 'object', embed: 'object',
  empty: 'xmlhttprequest', report: 'csp_report',
};

const DROP_ANSWER = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
  // Tarayıcıyı UDP'ye (HTTP/3) ya da raporlama sunucularına yönlendirenler
  'alt-svc', 'nel', 'report-to', 'reporting-endpoints', 'expect-ct', 'public-key-pins',
]);

const identity = new SideStore('proxy', { secret: '' });

class ProxyServer extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.running = false;
    this.server = null;
    this.mitm = null;
    this.port = 0;
    this.version = 0;
    this.pageSecret = '';
    this.sweepTimer = null;
    /** soket → { host, port, startedAt, role, via, open } */
    this.tunnels = new Map();
    this.sessions = new Set();        // HTTP/2 oturumları
    this.plans = new Map();           // istemci portu → { role, siteId, foreign, agent }
    this.pages = new Map();           // sayfa kimliği → { siteId, url, host, at }
    this.frames = new Map();          // ana makine → Map(siteId → son görülme)
    this.passes = new Map();          // "yine de aç" denen ana makine → bitiş
    this._forgetPrograms();
    this.counters = emptyCounters();

    ca.on('trust', () => { this._forgetPrograms(); if (this.running) this._dropTunnels(() => true); });
  }

  // -------------------------------------------------------------------- yaşam

  async start() {
    if (this.running) return { ok: true, alreadyRunning: true };
    try {
      ca.ensure();
    } catch (err) {
      log.error('proxy', `Root certificate unavailable: ${err.message}`);
      return { ok: false, error: say(`The certificate could not be prepared: ${err.message}`, `Sertifika hazırlanamadı: ${err.message}`) };
    }

    this.counters = emptyCounters();
    this._forgetPrograms();
    this.pageSecret = crypto.randomBytes(16).toString('hex');
    this._createMitm();
    this.server = http.createServer({ maxHeaderSize: 65_536, requestTimeout: 0, headersTimeout: 60_000 });
    this.server.on('request', (req, res) => this._onPlain(req, res));
    this.server.on('connect', (req, socket, head) => this._onConnect(req, socket, head));
    this.server.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head, 'http:'));
    this.server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });

    try {
      this.port = await this._listen();
    } catch (err) {
      this.server = null;
      log.error('proxy', `Could not start: ${err.message}`);
      return { ok: false, error: say(`The local proxy could not be started: ${err.message}`, `Yerel ara sunucu başlatılamadı: ${err.message}`) };
    }

    this.server.on('error', (err) => log.error('proxy', `Server error: ${err.message}`));
    this.version = Date.now();
    this.running = true;
    this.sweepTimer = setInterval(() => this._sweep(), 30_000);
    this.sweepTimer.unref();
    log.info('proxy', `Listening on 127.0.0.1:${this.port}`);
    this.emit('state', this.status());
    return { ok: true };
  }

  /** Ayardaki port doluysa sıradaki boş porta geçer; adres tarayıcıya PAC ile verilir. */
  async _listen() {
    const { listenHost, listenPort } = store.get().proxy;
    for (let step = 0; ; step += 1) {
      const wanted = step < PORT_TRIES ? listenPort + step : 0;
      try {
        await new Promise((resolve, reject) => {
          this.server.once('error', reject);
          this.server.listen(wanted, listenHost, () => { this.server.removeListener('error', reject); resolve(); });
        });
        if (step) log.warn('proxy', `Port ${listenPort} is taken, using ${this.server.address().port}`);
        return this.server.address().port;
      } catch (err) {
        if (!['EADDRINUSE', 'EACCES'].includes(err.code) || wanted === 0) throw err;
      }
    }
  }

  async stop() {
    clearInterval(this.sweepTimer);
    for (const socket of this.tunnels.keys()) socket.destroy();
    for (const session of this.sessions) session.destroy();
    this.tunnels.clear();
    this.sessions.clear();
    this.plans.clear();
    this.pages.clear();

    if (this.server) {
      const { server } = this;
      this.server = null;
      server.closeAllConnections();
      await Promise.race([
        new Promise((resolve) => { server.close(resolve); }),
        new Promise((resolve) => { setTimeout(resolve, 1000); }),
      ]);
    }
    this.mitm = null;
    if (this.running) log.info('proxy', 'Stopped');
    this.running = false;
    this.emit('state', this.status());
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  status() {
    return {
      running: this.running,
      host: store.get().proxy.listenHost,
      port: this.port || store.get().proxy.listenPort,
      counters: { ...this.counters },
      openPages: [...this._liveSites()].map((site) => site.host),
      ca: ca.info(),
    };
  }

  /** Windows ayarına yazılacak adres. Sürüm değişince tarayıcı yeniden okur. */
  pacUrl() {
    return `http://127.0.0.1:${this.port}/${secret()}/${ID}.pac?v=${this.version}`;
  }

  /** İzin listesi ya da port değiştiğinde tarayıcının betiği yenilemesi için. */
  bumpPac() {
    this.version = Date.now();
    return this.pacUrl();
  }

  // ----------------------------------------------------------- açık sayfalar

  _touchPage(id, siteId, url) {
    const fresh = !this._isLive(siteId);
    this.pages.set(id, { siteId, url, host: hostOf(url), at: Date.now() });
    if (this.pages.size > 2000) this.pages.delete(this.pages.keys().next().value);
    // Sayfa açılmadan kurulmuş ham bağlantılar reklam sunucularına ait olabilir.
    if (fresh) this._dropTunnels((entry) => entry.port === 443 && Boolean(this._plan(entry.host)));
  }

  _isLive(siteId) {
    const limit = Date.now() - PAGE_TTL_MS;
    for (const page of this.pages.values()) if (page.siteId === siteId && page.at > limit) return true;
    return false;
  }

  /** O an açık sayfası olan, filtresi hâlâ açık siteler. */
  * _liveSites() {
    const limit = Date.now() - PAGE_TTL_MS;
    const seen = new Set();
    for (const page of this.pages.values()) {
      if (page.at <= limit || seen.has(page.siteId)) continue;
      seen.add(page.siteId);
      const site = store.findSite(page.siteId);
      if (site && site.enabled && site.adblock.enabled) yield site;
    }
  }

  _sweep() {
    const now = Date.now();
    for (const [id, page] of this.pages) if (page.at < now - PAGE_TTL_MS) this.pages.delete(id);
    for (const [host, sites] of this.frames) {
      for (const [siteId, at] of sites) if (at < now - FRAME_TTL_MS) sites.delete(siteId);
      if (!sites.size) this.frames.delete(host);
    }
    for (const [host, until] of this.passes) if (until < now) this.passes.delete(host);
  }

  /**
   * Bu ana makineye giden TLS açılacak mı?
   * @returns {{ role: 'site'|'frame'|'ad', site: object }|null}
   */
  _plan(host) {
    if (!ca.trusted || rules.isAllowlisted(host)) return null;
    const own = rules.siteFor(host);
    if (own) return own.adblock.enabled ? { role: 'site', site: own } : null;
    if (!this.pages.size || moves.neverFilter(host)) return null;

    const frame = this.frames.get(host);
    for (const site of this._liveSites()) {
      if (frame?.has(site.id)) return { role: 'frame', site };
      if (blocker.matchHost(host, { pageUrl: `https://${site.host}/`, siteId: site.id })) return { role: 'ad', site };
    }
    return null;
  }

  _dropTunnels(match) {
    for (const [socket, entry] of this.tunnels) {
      if (entry.role === 'client' && !entry.open && match(entry)) socket.destroy();
    }
  }

  // ----------------------------------------------- sertifikayı tanımayanlar

  _forgetPrograms() {
    this.friends = new Set();         // sertifikayı kabul etmiş User-Agent'lar
    this.strangers = new Map();       // reddedenler → { until, strikes }
  }

  /**
   * Windows'un sertifikalarına bakmayan bir program siteyi hata sayfası olarak
   * görmesin: sonraki bağlantıları açılmadan, sitenin kendi sertifikasıyla geçer.
   */
  _onRejected(agent) {
    if (this.friends.has(agent)) return;
    const strikes = (this.strangers.get(agent)?.strikes || 0) + 1;
    this.strangers.set(agent, { strikes, until: Date.now() + Math.min(STRANGER_MS * 6 ** (strikes - 1), STRANGER_MAX_MS) });
    if (strikes === 1) log.warn('proxy', 'A program does not accept the certificate; it gets the pages unchanged', { agent: agent.slice(0, 160) });
  }

  // ------------------------------------------------------------------ CONNECT

  _onConnect(req, client, head) {
    client.on('error', () => client.destroy());
    const [host, portText] = outbound.splitAuthority(req.url);
    const port = Number(portText) || 443;
    if (!host) { refuse(client, '400 Bad Request'); return; }

    const entry = { host, port, startedAt: Date.now(), role: 'client' };
    this.tunnels.set(client, entry);
    client.once('close', () => this.tunnels.delete(client));

    const verdict = policy.evaluate({ host, at: Date.now() });
    if (!verdict.allow) {
      this.counters.denied += 1;
      refuse(client, '403 Forbidden');
      this._report({ action: 'denied', host, url: `https://${host}/`, detail: verdict.reason });
      return;
    }

    const agent = req.headers['user-agent'] || '';
    const plan = this.strangers.get(agent)?.until > Date.now() ? null : this._plan(host);
    if (!plan) { this._tunnel(client, host, port, head); return; }

    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // Şifresiz WebSocket de CONNECT ile gelir; TLS olduğu ilk bayttan anlaşılır.
    firstChunk(client, head, (chunk) => {
      if (!chunk) return;
      if (chunk[0] !== 0x16) { this._tunnel(client, host, port, null, true); return; }
      entry.open = true;
      this.counters.intercepted += 1;
      const key = client.remotePort;
      this.plans.set(key, { role: plan.role, siteId: plan.site.id, foreign: false, agent });
      client.once('close', () => this.plans.delete(key));
      this.mitm.emit('connection', client);
    });
  }

  /** Vekil protokolü konuşmayan bağlantı; hedefi başka yoldan bulundu (bkz. direct.js). */
  passThrough(client, host, port, head) {
    this.tunnels.set(client, { host, port, startedAt: Date.now(), role: 'client' });
    client.once('close', () => this.tunnels.delete(client));

    const verdict = policy.evaluate({ host, at: Date.now() });
    if (verdict.allow) { this._tunnel(client, host, port, head, true); return; }
    this.counters.denied += 1;
    client.destroy();
    this._report({ action: 'denied', host, url: `https://${host}/`, detail: verdict.reason });
  }

  _tunnel(client, host, port, head, answered = false) {
    this.counters.tunneled += 1;
    const site = rules.siteFor(host);
    const via = upstream.upstreamForSite(site);
    const track = (socket) => {
      this.tunnels.set(socket, { host, port, startedAt: Date.now(), role: 'origin', via: via?.name || null });
      socket.once('close', () => this.tunnels.delete(socket));
    };
    const fail = (err) => {
      this.counters.errors += 1;
      log.debug('proxy', `${host}:${port} not connected: ${err.message}`);
      this._report({ action: 'error', host, url: `https://${host}/`, detail: err.message, code: err.code });
    };

    tunnel.open({ host, port, via, clientSocket: client }).then((serverSocket) => {
      track(serverSocket);
      if (!answered) client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      tunnel.join({ clientSocket: client, serverSocket, host, port, via, head, onServer: track, onFail: fail });
      if (site) history.bumpSite(site.id, { requests: 1 });
      this._report({ action: 'tunnel', host, url: `https://${host}/`, site, via: via?.name || null });
    }).catch((err) => {
      // Yanıtsız kapatılırsa tarayıcı vekili bozuk sayıp beş dakika atlıyor.
      if (answered) client.destroy();
      else refuse(client, '502 Bad Gateway');
      if (err.code !== 'ABORTED') fail(err);
    });
  }

  // ------------------------------------------------------------------- süzme

  _createMitm() {
    this.mitm = http2.createSecureServer({
      allowHTTP1: true,
      SNICallback: (name, callback) => {
        try { callback(null, ca.contextFor(name)); } catch (err) { callback(err); }
      },
      maxHeaderSize: 65_536,
      settings: { initialWindowSize: 1024 * 1024, maxHeaderListSize: 256 * 1024 },
    });
    this.mitm.on('request', (req, res) => this._onRequest(req, res, 'https:'));
    this.mitm.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head, 'https:'));
    this.mitm.on('session', (session) => {
      this.sessions.add(session);
      session.once('close', () => this.sessions.delete(session));
    });
    this.mitm.on('sessionError', (err) => log.debug('proxy', `HTTP/2 session: ${err.message}`));
    this.mitm.on('secureConnection', (socket) => {
      const plan = this.plans.get(socket.remotePort);
      if (plan) { this.friends.add(plan.agent); this.strangers.delete(plan.agent); }
    });
    this.mitm.on('tlsClientError', (err, socket) => {
      if (!/UNKNOWN_CA|CERTIFICATE_UNKNOWN|BAD_CERTIFICATE/.test(err.code)) return;
      const plan = this.plans.get(socket.remotePort);
      if (plan) this._onRejected(plan.agent);
      ca.verifyInstalled().catch(() => {});
    });
  }

  /** Şifresiz istekler ve tarayıcının vekil betiğini istemesi. */
  _onPlain(req, res) {
    if (req.url.startsWith('/')) {
      if (req.url.startsWith(`/${secret()}/`) && req.url.includes('.pac')) {
        res.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig', 'cache-control': 'no-store' });
        res.end(pac.script({ port: this.port, allowlist: store.get().allowlist }));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    this._onRequest(req, res, 'http:');
  }

  _onRequest(req, res, scheme) {
    res.on('error', () => {});
    req.on('error', () => {});

    let url;
    try {
      url = scheme === 'http:'
        ? new URL(req.url)
        : new URL(req.url, `https://${req.headers[':authority'] || req.headers.host}`);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (scheme === 'http:' && Number(url.port) === this.port && /^(127\.|localhost$)/.test(url.hostname)) {
      res.writeHead(404);
      res.end();
      return;
    }

    this.counters.requests += 1;
    history.bump({ proxyRequests: 1 });
    const x = { req, res, url, host: url.hostname, type: typeOf(req, url), done: false };
    x.owner = this._ownerOf(x);

    this._serve(x).catch((err) => this._fail(x, err));
  }

  /**
   * İsteğin hangi süzülen sayfaya ait olduğunu bulur. Listede olmayan bir
   * sayfadan geliyorsa null: o istek hiç dokunulmadan iletilir.
   */
  _ownerOf({ req, host, type }) {
    const own = rules.filteredSite(host);
    if (own) return { role: 'site', site: own };

    const plan = this.plans.get(req.socket?.remotePort);
    const from = hostOf(req.headers.referer) || hostOf(req.headers.origin);
    if (from) {
      const source = rules.filteredSite(from) ? { site: rules.filteredSite(from) } : this._plan(from);
      if (!source) { if (plan && from !== host) plan.foreign = true; return null; }
      return { role: plan?.role || 'ad', site: source.site };
    }
    if (!plan || plan.foreign) return null;
    if (type === 'main_frame' && req.headers['sec-fetch-site'] === 'none') return null;   // elle yazılmış
    const site = store.findSite(plan.siteId);
    return site ? { role: plan.role, site } : null;
  }

  async _serve(x) {
    const { req, res, url, host, type, owner } = x;

    if (policy.isActive()) {
      const verdict = policy.evaluate({ host, at: Date.now() });
      if (!verdict.allow) {
        this.counters.denied += 1;
        send(res, 403, { 'content-type': 'text/html; charset=utf-8' }, pages.denied({ reason: verdict.reason }));
        this._report({ action: 'denied', host, url: url.href, detail: verdict.reason });
        return;
      }
    }

    if (!owner) { await this._forward(x, null); return; }

    const token = this._token(host);
    if (url.pathname.startsWith(`/${token}/`)) { await this._message(x, url.pathname.slice(token.length + 2)); return; }

    const { site } = owner;
    const pageUrl = pageOf(req.headers, site);
    const topLevel = type === 'main_frame';

    if (topLevel && owner.role !== 'site') {
      // Listelenen sayfadan başka bir adrese geçiş: reklamsa durdurulur, değilse
      // o sayfa bizim değildir ve dokunulmaz.
      const passed = (this.passes.get(host) || 0) > Date.now();
      if (!passed && blocker.matchPopup(url.href, { pageUrl, siteId: site.id })) { this._refusePopup(x); return; }
      await this._forward(x, null);
      return;
    }

    if (!topLevel) {
      const hit = blocker.match({ url: url.href, type, pageUrl, siteId: site.id });
      if (hit) { this._refuse(x, hit); return; }
    }

    history.bumpSite(site.id, { requests: 1 });
    await this._forward(x, topLevel || type === 'sub_frame' ? owner : null);
  }

  /**
   * İsteği hedefe iletir.
   * @param {object|null} filtered  doluysa yanıt bir belgedir ve süzülür
   */
  async _forward(x, filtered) {
    const { req, res, url } = x;
    const headers = { ...req.headers };
    if (filtered) {
      // "Değişmedi" yanıtı, betiğin yerleştirilmediği eski kopyayı gösterirdi.
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }

    const cancel = new AbortController();
    res.once('close', () => { if (!x.done) cancel.abort(); });

    const answer = await outbound.request({
      method: req.method,
      url: url.href,
      headers,
      body: hasBody(req) ? req : null,
      signal: cancel.signal,
    });
    x.answered = true;
    if (x.type === 'main_frame' && x.owner?.role === 'site') this._noticeMove(x, answer);

    const out = answerHeaders(answer.headers);
    if (filtered && isHtml(answer)) { await this._filterDocument(x, filtered.site, answer, out); return; }

    res.writeHead(answer.status, out);
    await this._pipe(x, answer.body);
  }

  async _filterDocument(x, site, answer, headers) {
    const { req, res, url, host, type } = x;
    const isFrame = type === 'sub_frame';
    const start = await peek(answer.body);
    const charset = html.charsetOf(answer.headers['content-type'], start);
    if (charset === 'utf-16') {
      res.writeHead(answer.status, headers);
      await this._pipe(x, answer.body);
      return;
    }

    const pageId = crypto.randomBytes(9).toString('base64url');
    const nonce = crypto.randomBytes(12).toString('base64url');
    const token = this._token(host);
    this._touchPage(pageId, site.id, url.href);

    const pageUrl = isFrame ? pageOf(req.headers, site) : url.href;
    const assets = blocker.pageAssets({ url: url.href, siteId: site.id, classes: [], ids: [], hrefs: [] });
    const script = pagescript.build({
      token,
      pageId,
      nonce,
      lang: language.current(),
      name: NAME,
      isFrame,
      blockPopups: site.adblock.blockPopups !== false,
      unlockScroll: true,
      denyNotifications: true,
      ownHosts: ownHosts(site),
      allowedPopupHosts: [...this.passes.keys()],
      extended: assets.extended,
      lateCss: true,
    });

    delete headers['content-length'];
    delete headers.etag;
    delete headers['last-modified'];
    delete headers['content-security-policy-report-only'];
    headers['cache-control'] = 'private, no-cache';
    headers['content-type'] = `text/html${charset ? `; charset=${charset}` : ''}`;
    if (headers['content-security-policy']) {
      headers['content-security-policy'] = html.relaxPolicy(headers['content-security-policy'], {
        nonce, endpoint: `${url.origin}/${token}/`,
      });
    }
    if (assets.csp) {
      headers['content-security-policy'] = [headers['content-security-policy'], assets.csp].filter(Boolean).join(', ');
    }

    const body = html.rewrite(answer.body, {
      head: html.buildHead({ nonce, css: assets.css, scripts: [script, ...assets.scripts] }),
      pageUrl: url.href,
      selectors: assets.html,
      isBlocked: (address, kind) => Boolean(blocker.match({ url: address, type: kind, pageUrl: url.href, siteId: site.id })),
      onFrame: (name) => this._learnFrame(name, site),
    });

    res.writeHead(answer.status, headers);
    this._report({ action: 'filtered', host, url: url.href, site, from: isFrame ? pageUrl : null });
    await this._pipe(x, Readable.from(body, { objectMode: false }));
  }

  _pipe(x, body) {
    return new Promise((resolve) => {
      if (x.req.method === 'HEAD') { body.destroy(); x.done = true; x.res.end(); resolve(); return; }
      pipeline(body, x.res, (err) => {
        x.done = true;
        // Yarım kalan yanıt düzgün bitmiş gibi kapatılmaz; tarayıcı yeniden ister.
        if (err && !x.res.writableEnded) x.res.destroy?.();
        resolve();
      });
    });
  }

  /** Gömülü oynatıcı: bundan sonra bu adresin sayfaları da süzülür. */
  _learnFrame(host, site) {
    if (!host || rules.siteFor(host) || rules.isAllowlisted(host) || moves.neverFilter(host)) return false;
    if (blocker.matchHost(host, { pageUrl: `https://${site.host}/`, siteId: site.id })) return false;
    let sites = this.frames.get(host);
    const known = Boolean(sites?.has(site.id));
    if (!sites) { sites = new Map(); this.frames.set(host, sites); }
    sites.set(site.id, Date.now());
    if (this.frames.size > 500) this.frames.delete(this.frames.keys().next().value);
    if (!known) this._dropTunnels((entry) => entry.host === host);
    return !known;
  }

  /** Site başka bir alan adına yönlendiriyorsa yeni adres de listeye alınır. */
  _noticeMove(x, answer) {
    if (answer.status < 300 || answer.status >= 400 || !answer.headers.location) return;
    let target;
    try { target = new URL(answer.headers.location, x.url).hostname; } catch { return; }
    const { site } = x.owner;
    if (!target || moves.sameSite(target, x.host) || rules.siteFor(target)?.id === site.id) return;
    this.noteMove(site, target);
  }

  /** @returns {boolean} yeni adres kendiliğinden eklendiyse true */
  noteMove(site, target) {
    const similar = moves.similarName(site.host, target) || (site.aliases || []).some((host) => moves.similarName(host, target));
    const movedTo = moves.registrable(target);
    if (similar && !rules.siteFor(movedTo)) {
      store.updateSite(site.id, { aliases: [...(site.aliases || []), movedTo].slice(-10) });
      log.info('sites', 'Added the new address of a site that moved');
    }
    this.emit('moved', { siteId: site.id, host: site.host, movedTo, similar });
    return similar;
  }

  // ------------------------------------------------------------------- engel

  _refuse(x, hit) {
    const { res, type, url } = x;
    const cors = { 'access-control-allow-origin': x.req.headers.origin || '*', 'access-control-allow-credentials': 'true' };
    if (hit.action === 'redirect' && hit.redirect) {
      send(res, 200, { 'content-type': hit.redirect.contentType, 'cache-control': 'no-store', ...cors }, hit.redirect.body);
    } else if (type === 'image') {
      send(res, 200, { 'content-type': 'image/gif', 'cache-control': 'no-store' }, EMPTY_GIF);
    } else if (type === 'sub_frame') {
      send(res, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, Buffer.from('<!doctype html><title></title>'));
    } else {
      send(res, 403, { 'cache-control': 'no-store', ...cors }, Buffer.alloc(0));
    }
    this._count(x.owner.site);
    this._report({ action: 'blocked', host: x.host, url: url.href, site: x.owner.site, type, filter: hit.filter });
  }

  _refusePopup(x) {
    const { res, host, url, owner } = x;
    const openUrl = `${url.origin}/${this._token(host)}/ac?u=${encodeURIComponent(url.href)}`;
    send(res, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'unsafe-url' },
      pages.popup({ host, openUrl }));
    this._count(owner.site);
    this._report({ action: 'popup', host, url: url.href, site: owner.site });
  }

  _count(site) {
    this.counters.blocked += 1;
    history.bump({ proxyBlocked: 1 });
    history.bumpSite(site.id, { requestsBlocked: 1 });
  }

  _fail(x, err) {
    x.done = true;
    const { req, res, host, url, type, owner } = x;
    if (err.code === 'ABORTED' || res.destroyed) return;
    this.counters.errors += 1;
    log.debug('proxy', `${host}: ${err.stack || err.message}`);
    this._report({ action: 'error', host, url: url.href, site: owner?.site, detail: err.detail || err.message, code: err.code });

    if (res.headersSent) { res.destroy?.(); return; }
    if (type !== 'main_frame' && type !== 'sub_frame') { send(res, 502, {}, Buffer.alloc(0)); return; }

    const state = STATE_BY_CODE[err.code] || 'unreachable';
    const { title, detail } = sitecheck.text({ host, state, status: null, code: err.code });
    send(res, 502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      pages.failed({ title, detail, code: err.code, url: req.method === 'GET' ? url.href : url.origin }));
  }

  // --------------------------------------------------------- sayfayla konuşma

  /** Sayfa her adreste ve her açılışta başka bir yol kullanır; site onu tanıyamaz. */
  _token(host) {
    return crypto.createHmac('sha256', this.pageSecret).update(host).digest('base64url').slice(0, 12);
  }

  async _message(x, rest) {
    const { req, res, url, owner } = x;
    const name = rest.split('?')[0];
    if (name === 'ac') {   // "yine de aç"
      const target = url.searchParams.get('u') || url.origin;
      this.passes.set(x.host, Date.now() + PASS_TTL_MS);
      send(res, 302, { location: hostOf(target) === x.host ? target : url.origin, 'cache-control': 'no-store' }, Buffer.alloc(0));
      return;
    }
    if (req.method !== 'POST') { send(res, 404, {}, Buffer.alloc(0)); return; }

    const message = await readJson(req);
    const pageId = String(message.p || '').slice(0, 40);
    const page = this.pages.get(pageId);
    const pageUrl = page?.url || pageOf(req.headers, owner.site);
    const { site } = owner;
    // Kum havuzundaki çerçevelerin kaynağı bilinmez; yol gizli olduğu için herkese açık yanıt sakıncasız.
    const reply = (value) => send(res, 200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }, Buffer.from(JSON.stringify(value)));

    if (name === 'css') {
      const { css, extended } = blocker.lateAssets({
        url: pageUrl, siteId: site.id, classes: names(message.c), ids: names(message.i), hrefs: names(message.h),
      });
      reply({ css, ext: extended });
    } else if (name === 'frames') {
      const list = Array.isArray(message.f) ? message.f.slice(0, 50) : [];
      const reload = list
        .filter((frame) => frame && typeof frame.h === 'string' && frame.w >= 120 && frame.y >= 80)
        .map((frame) => frame.h.toLowerCase())
        .filter((host) => this._learnFrame(host, site));
      reply({ reload });
    } else if (name === 'alive') {
      if (message.s === 'bye') this.pages.delete(pageId);
      else if (pageId) this._touchPage(pageId, site.id, pageUrl);
      send(res, 204, {}, null);
    } else if (name === 'popup') {
      this._count(site);
      this._report({ action: 'popup', host: String(message.h || '').slice(0, 253), url: `https://${String(message.h || '').slice(0, 253)}/`, site });
      send(res, 204, {}, null);
    } else {
      send(res, 404, {}, Buffer.alloc(0));
    }
  }

  // --------------------------------------------------------------- WebSocket

  _onUpgrade(req, client, head, scheme) {
    client.on('error', () => client.destroy());
    let url;
    try {
      url = new URL(/^https?:/i.test(req.url) ? req.url : `${scheme}//${req.headers.host}${req.url}`);
    } catch { client.destroy(); return; }

    const x = { req, url, host: url.hostname, type: 'websocket' };
    const owner = this._ownerOf(x);
    if (owner) {
      const hit = blocker.match({
        url: url.href.replace(/^http/, 'ws'), type: 'websocket', pageUrl: pageOf(req.headers, owner.site), siteId: owner.site.id,
      });
      if (hit) {
        refuse(client, '403 Forbidden');
        this._count(owner.site);
        this._report({ action: 'blocked', host: x.host, url: url.href, site: owner.site, type: 'websocket', filter: hit.filter });
        return;
      }
    }

    outbound.openSocket(url, url.protocol === 'https:').then((server) => {
      if (client.destroyed) { server.destroy(); return; }
      this.tunnels.set(server, { host: x.host, port: Number(url.port) || 443, startedAt: Date.now(), role: 'origin' });
      server.once('close', () => { this.tunnels.delete(server); client.destroy(); });
      server.on('error', () => server.destroy());
      client.once('close', () => server.destroy());

      const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!/^proxy-/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      server.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
      if (head?.length) server.write(head);
      server.pipe(client).pipe(server);
    }, () => refuse(client, '502 Bad Gateway'));
  }

  // ----------------------------------------------------------------- bildirim

  _report(event) {
    const site = event.site ? { id: event.site.id, host: event.site.host } : null;
    const full = { ...event, site, at: Date.now() };
    this.emit('request', full);

    let attributedTo = null;
    if (!site && this.pages.size) {
      // CONNECT hangi sayfadan geldiğini söylemez; tek sayfa açıksa ona yazılır.
      const live = [...this._liveSites()];
      if (live.length === 1 && !rules.siteFor(event.host)) attributedTo = { id: live[0].id, host: live[0].host };
    }
    eventlog.record({ ...full, attributedTo });
  }
}

// ------------------------------------------------------------------- yardımcı

const STATE_BY_CODE = {
  ENOTFOUND: 'no-site',
  ECONNRESET: 'cut',
  ECONNREFUSED: 'down',
  ETIMEDOUT: 'unreachable',
  CERT: 'bad-certificate',
};

function emptyCounters() {
  return { requests: 0, blocked: 0, intercepted: 0, tunneled: 0, errors: 0, denied: 0 };
}

/** Bu kuruluma özgü gizli yol; başka programlar betiği tahmin edip okuyamaz. */
function secret() {
  const data = identity.get();
  if (!data.secret) identity.update((d) => { d.secret = crypto.randomBytes(16).toString('hex'); });
  return identity.get().secret;
}

function hostOf(address) {
  if (!address || address === 'null') return '';
  try { return new URL(address).hostname; } catch { return ''; }
}

function pageOf(headers, site) {
  const { referer } = headers;
  return hostOf(referer) ? referer : `https://${site.host}/`;
}

function ownHosts(site) {
  return [...new Set([site.host, ...(site.aliases || [])].map((host) => moves.registrable(host)))];
}

function names(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, 5000) : [];
}

function typeOf(req, url) {
  const { headers } = req;
  const dest = headers['sec-fetch-dest'];
  if (dest === 'empty' && req.method === 'POST' && headers['sec-fetch-mode'] === 'no-cors') return 'ping';
  if (dest) return TYPES[dest] || 'other';

  // Şifresiz sayfalarda tarayıcı bu başlıkları göndermez.
  const accept = String(headers.accept || '');
  if (headers['upgrade-insecure-requests'] || accept.startsWith('text/html')) return 'main_frame';
  if (accept.startsWith('image/')) return 'image';
  if (accept.startsWith('text/css')) return 'stylesheet';
  if (/\.m?js$/i.test(url.pathname)) return 'script';
  if (/\.(woff2?|ttf|otf)$/i.test(url.pathname)) return 'font';
  if (/\.(mp4|webm|m3u8|ts|mp3)$/i.test(url.pathname)) return 'media';
  return headers['x-requested-with'] ? 'xmlhttprequest' : 'other';
}

function hasBody(req) {
  if (req.stream) return !req.stream.endAfterHeaders;
  return Number(req.headers['content-length']) > 0 || Boolean(req.headers['transfer-encoding']);
}

function isHtml(answer) {
  const type = String(answer.headers['content-type'] || '').toLowerCase();
  if (type && !type.includes('text/html')) return false;
  if (answer.status === 204 || answer.status === 304 || (answer.status >= 300 && answer.status < 400)) return false;
  // İnsan denetimi sayfaları en küçük değişikliği robot belirtisi sayıyor.
  if (/challenge/i.test(answer.headers['cf-mitigated'] || '')) return false;
  return !/^\s*attachment/i.test(answer.headers['content-disposition'] || '');
}

/** Tarayıcıya gidecek başlıklar; geçersiz karakterler Node'u durdurmasın. */
function answerHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (DROP_ANSWER.has(name) || name.startsWith(':')) continue;
    out[name] = Array.isArray(value) ? value.map(headerText) : headerText(value);
  }
  return out;
}

function headerText(value) {
  const text = String(value);
  const bytes = /[^\x00-\xff]/.test(text) ? Buffer.from(text, 'utf8').toString('latin1') : text;
  return bytes.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '');
}

function send(res, status, headers, body) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, body ? { ...headers, 'content-length': body.length } : headers);
  res.end(body || undefined);
}

function refuse(socket, status) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}

/** Soketin ilk baytlarını okuyup geri koyar. */
function firstChunk(socket, head, callback) {
  if (head?.length) { socket.pause(); socket.unshift(head); callback(head); return; }
  const done = () => { socket.removeListener('data', onData); socket.removeListener('close', onClose); };
  const onData = (chunk) => { done(); socket.pause(); socket.unshift(chunk); callback(chunk); };
  const onClose = () => { done(); callback(null); };
  socket.on('data', onData);
  socket.on('close', onClose);
  socket.resume();
}

/** Gövdenin ilk parçasına bakar, akışa dokunmaz. */
function peek(body) {
  return new Promise((resolve, reject) => {
    const finish = (value) => {
      body.removeListener('readable', onReadable);
      body.removeListener('error', onError);
      body.removeListener('end', onEnd);
      resolve(value);
    };
    const onReadable = () => {
      const chunk = body.read();
      if (chunk === null) return;
      body.unshift(chunk);
      finish(chunk);
    };
    const onEnd = () => finish(Buffer.alloc(0));
    const onError = (err) => reject(Object.assign(err, { code: err.code || 'ECONNRESET' }));
    body.on('readable', onReadable);
    body.on('error', onError);
    body.on('end', onEnd);
  });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_MESSAGE) return {};
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

module.exports = new ProxyServer();
module.exports.PAGE_TTL_MS = PAGE_TTL_MS;
