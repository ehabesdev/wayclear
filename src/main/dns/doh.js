'use strict';

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const http2 = require('node:http2');
const dnsPacket = require('dns-packet');

const { DOH_PROVIDERS } = require('../rules/presets');
const strategies = require('../proxy/strategies');
const netwatch = require('../net/netwatch');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Şifreli DNS (DNS over HTTPS) istemcisi.
 *
 * Sağlayıcıya adıyla değil IP adresiyle bağlanılır: bu uygulama sistemin
 * çözümleyicisi olabilir, kendi kendine soramaz.
 *
 * Birincil sağlayıcı gecikirse zaman aşımı beklenmez; yedek de sorulur ve ilk
 * geçerli yanıt kullanılır.
 */

const MAX_ANSWER_BYTES = 64 * 1024;
const HANDSHAKE_MS = 8000;
/** İlk adres bu sürede bağlanmazsa ikincisi de denenir. */
const SECOND_ADDRESS_MS = 400;
/** Yedek sağlayıcıya geçmeden önce beklenen süre: ölçülen gecikmenin üç katı. */
const OVERLAP_DEFAULT_MS = 350;
const OVERLAP_MIN_MS = 250;
const OVERLAP_MAX_MS = 900;
/** Üst üste bu kadar hata veren sağlayıcı bir süre en sona alınır. */
const PENALTY_FAILURES = 3;
const PENALTY_MS = 60_000;
const IDLE_MS = 120_000;
/** Bu kadar sessiz kalmış bağlantı, kullanılırken hemen yoklanır. */
const QUIET_MS = 8000;
/** Soru bu sürede yanıtlanmadıysa bağlantı, yeni kullanılmış olsa da yoklanır. */
const SLOW_MS = 500;
const PING_MS = 1000;
const BOOTSTRAP_TTL_MS = 5 * 60_000;
const DNS_MESSAGE = 'application/dns-message';
/** HTTP/1.1 konuşan sağlayıcıya aynı anda en çok bu kadar istek gider. */
const H1_PARALLEL = 6;

class DohClient {
  constructor() {
    this.links = new Map();      // sağlayıcı anahtarı → Link
    this.inflight = new Map();   // "ad|tür" → Promise
    this.latency = new Map();    // sağlayıcı kimliği → kurulu bağlantıdaki ortalama süre (ms)
    this.firstAnswer = new Map(); // sağlayıcı kimliği → bağlantı kurmayı da içeren ilk süre
    this.failures = new Map();   // sağlayıcı kimliği → üst üste hata
    this.failedAt = new Map();
    this.bootstrap = new Map();  // ana makine adı → { ips, expires }
    this.last = null;

    // Açık bağlantılar eski ağa aittir.
    netwatch.on('changed', () => this.reset());
    store.on('changed', () => this._prune());
  }

  /** Ayarlardaki birincil ve yedek sağlayıcı; kullanıcının seçmediği sorulmaz. */
  resolveProviders() {
    const config = store.get().dns;
    const list = [];
    for (const id of [config.provider, config.fallbackProvider]) {
      const provider = describe(id, config.customDohUrl);
      if (provider && !list.some((other) => other.key === provider.key)) list.push(provider);
    }
    if (!list.length) list.push(describe('cloudflare'));
    return list;
  }

  /**
   * @param {{name: string, type: string}} question
   * @returns {Promise<object>} çözülmüş dns-packet; `rcode` NOERROR ya da NXDOMAIN
   */
  query(question, { timeoutMs } = {}) {
    const name = String(question.name || '').toLowerCase().replace(/\.$/, '');
    const type = String(question.type || 'A').toUpperCase();
    const key = `${name}|${type}`;

    const running = this.inflight.get(key);
    if (running) return running;

    const task = this._resolve({ name, type }, timeoutMs || store.get().dns.timeoutMs || 5000)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  _resolve(question, timeoutMs) {
    const providers = this._ordered();
    const body = encode(question);
    const deadline = Date.now() + timeoutMs;

    return new Promise((resolve, reject) => {
      const reasons = [];
      let replaced = 0;      // sertifikası değiştirilmiş gelen yanıtlar
      let next = 0;
      let active = 0;
      let settled = false;
      let overlap = null;

      const finish = (err, packet) => {
        if (settled) return;
        settled = true;
        clearTimeout(overlap);
        clearTimeout(overall);
        if (err) reject(err); else resolve(packet);
      };
      const giveUp = () => finish(Object.assign(
        new Error(say(`Encrypted DNS did not answer (${reasons.join('; ') || 'timeout'})`, `Şifreli DNS yanıt vermedi (${reasons.join('; ') || 'süre doldu'})`)),
        { code: 'EDOH', intercepted: replaced > 0 && replaced === reasons.length },
      ));
      const overall = setTimeout(giveUp, timeoutMs);
      overall.unref();

      const start = () => {
        clearTimeout(overlap);
        if (settled || next >= providers.length) return;
        const provider = providers[next];
        next += 1;
        active += 1;

        this._ask(provider, body, question, deadline).then(
          (packet) => {
            active -= 1;
            if (!settled) this.last = provider.id;
            finish(null, packet);
          },
          (err) => {
            active -= 1;
            reasons.push(`${provider.name}: ${err.message}`);
            if (err.code === 'CERT') replaced += 1;
            log.debug('doh', `${provider.name} did not answer: ${err.message}`, { question: question.name });
            if (next < providers.length) start();
            else if (!active) giveUp();
          },
        );

        if (next < providers.length) {
          overlap = setTimeout(start, this._overlapMs(provider));
          overlap.unref();
        }
      };
      start();
    });
  }

  /** Tek sağlayıcıya sorar, yanıtı denetler ve sağlayıcının karnesini günceller. */
  async _ask(provider, body, question, deadline) {
    const started = Date.now();
    try {
      const { data, warm } = await this._link(provider).ask(body, deadline);
      const packet = check(data, question);
      this._noteLatency(provider.id, Date.now() - started, warm);
      this.failures.set(provider.id, 0);
      return packet;
    } catch (err) {
      this.failures.set(provider.id, (this.failures.get(provider.id) || 0) + 1);
      this.failedAt.set(provider.id, Date.now());
      throw err;
    }
  }

  /** Bağlantı kurma süresi ortalamaya katılmaz; yoksa her sorguda yedek de sorulurdu. */
  _noteLatency(id, ms, warm) {
    if (!warm) { this.firstAnswer.set(id, ms); return; }
    const previous = this.latency.get(id);
    this.latency.set(id, previous ? Math.round(previous * 0.7 + ms * 0.3) : ms);
  }

  _overlapMs(provider) {
    const known = this.latency.get(provider.id);
    if (!known) return OVERLAP_DEFAULT_MS;
    return Math.max(OVERLAP_MIN_MS, Math.min(OVERLAP_MAX_MS, known * 3));
  }

  /** Sürekli hata veren sağlayıcı bir süre en son sorulur; kendiliğinden geri döner. */
  _ordered() {
    const penalised = (provider) => (this.failures.get(provider.id) || 0) >= PENALTY_FAILURES
      && Date.now() - (this.failedAt.get(provider.id) || 0) < PENALTY_MS;
    const providers = this.resolveProviders();
    return [...providers.filter((p) => !penalised(p)), ...providers.filter(penalised)];
  }

  _link(provider) {
    let link = this.links.get(provider.key);
    if (!link) {
      link = new Link(provider, (host) => this._bootstrap(host, provider));
      this.links.set(provider.key, link);
    }
    return link;
  }

  /** Ayarlardan çıkarılan sağlayıcının bağlantısı açık kalmaz. */
  _prune() {
    if (!this.links.size) return;
    const wanted = new Set(this.resolveProviders().map((provider) => provider.key));
    for (const [key, link] of this.links) {
      if (wanted.has(key)) continue;
      link.close();
      this.links.delete(key);
    }
  }

  /**
   * Özel adresin sunucusunu bulur: önce sabit adresli öteki sağlayıcıya sorulur,
   * o yoksa düz DNS'e. Yanlış bir adres zarar vermez; sertifika tutmaz.
   */
  async _bootstrap(hostname, self) {
    const cached = this.bootstrap.get(hostname);
    if (cached && cached.expires > Date.now()) return cached.ips;

    let ips = [];
    const helper = this.resolveProviders().find((p) => p.key !== self.key && p.ips.length);
    if (helper) {
      const question = { name: hostname, type: 'A' };
      ips = await this._ask(helper, encode(question), question, Date.now() + 4000)
        .then((packet) => packet.answers.filter((r) => r.type === 'A').map((r) => r.data), () => []);
    }
    if (!ips.length) {
      const { Resolver } = require('node:dns').promises;
      const resolver = new Resolver({ timeout: 2500, tries: 1 });
      resolver.setServers(['1.1.1.1', '9.9.9.9']);
      ips = await resolver.resolve4(hostname).catch(() => []);
    }
    if (!ips.length) throw new Error(say('server address not found', 'sunucu adresi bulunamadı'));

    this.bootstrap.set(hostname, { ips, expires: Date.now() + BOOTSTRAP_TTL_MS });
    return ips;
  }

  /** Ayarlar ekranındaki "Sına" düğmesi. */
  async measureLatency(providerId) {
    const provider = describe(providerId, store.get().dns.customDohUrl);
    if (!provider) return { ok: false, error: say('Enter an address first.', 'Önce bir adres yazın.') };

    const temporary = !this.links.has(provider.key);
    const link = this._link(provider);
    const question = { name: 'example.com', type: 'A' };
    const body = encode(question);
    try {
      // İlk soru bağlantıyı kurar; ölçülen, kurulu bağlantıdaki yanıt süresidir.
      check((await link.ask(body, Date.now() + 6000)).data, question);
      const started = Date.now();
      check((await link.ask(body, Date.now() + 4000)).data, question);
      const ms = Date.now() - started;
      this._noteLatency(provider.id, ms, true);
      return { ok: true, ms, protocol: link.protocol };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      if (temporary) { link.close(); this.links.delete(provider.key); }
    }
  }

  status() {
    const protocols = {};
    for (const link of this.links.values()) if (link.protocol) protocols[link.provider.id] = link.protocol;
    return {
      latency: { ...Object.fromEntries(this.firstAnswer), ...Object.fromEntries(this.latency) },
      failures: Object.fromEntries(this.failures),
      protocols,
      last: this.last,
    };
  }

  /** Ağ değişti: açık bağlantılar bırakılır, süren sorgular yenisinde yinelenir. */
  reset() {
    for (const link of this.links.values()) link.reset();
    this.bootstrap.clear();
    this.failures.clear();
    this.failedAt.clear();
  }

  /** Bütün bağlantıları kapatır; süren sorgular hatayla biter. */
  close() {
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.bootstrap.clear();
  }
}

/**
 * Tek sağlayıcıya açık bağlantı: HTTP/2 oturumu ya da HTTP/1.1 havuzu.
 */
class Link {
  constructor(provider, bootstrap) {
    this.provider = provider;
    this.bootstrap = bootstrap;
    this.session = null;
    this.agent = null;
    this.opening = null;
    this.spare = [];        // el sıkışması bitmiş, henüz kullanılmamış HTTP/1.1 bağlantıları
    this.busy = 0;          // süren HTTP/1.1 istekleri
    this.queue = [];        // sırasını bekleyenler
    this.protocol = null;
    this.closed = false;
  }

  /**
   * @returns {Promise<{ data: Buffer, warm: boolean }>} `warm`: hazır bağlantıdan yanıtlandı
   */
  async ask(body, deadline) {
    try {
      return await this._exchange(body, deadline);
    } catch (err) {
      // Uyku, ağ değişimi ya da sunucunun kapattığı bağlantı: bir kez yenisiyle sorulur.
      if (!err.stale || this.closed || deadline - Date.now() < 200) throw err;
    }
    const { data } = await this._exchange(body, deadline);
    return { data, warm: false };
  }

  async _exchange(body, deadline) {
    const warm = Boolean(this.session || this.agent);
    await within(this._channel(), deadline);
    const { session, agent } = this;
    try {
      if (session) return { data: await this._viaSession(session, body, deadline), warm };
      if (agent) return { data: await this._inTurn(() => this._viaAgent(agent, body, deadline)), warm };
      throw transportError();
    } catch (err) {
      if (err.transport) {
        // Yalnızca önceden açık duran bağlantıdaki kesinti yinelenir.
        err.stale = warm;
        if (session) this._drop(session);
      }
      throw err;
    }
  }

  _channel() {
    if (this.session || this.agent) return Promise.resolve();
    if (!this.opening) {
      this.opening = this._open(['h2', 'http/1.1'])
        .then((socket) => this._adopt(socket))
        .finally(() => { this.opening = null; });
    }
    return this.opening;
  }

  _adopt(socket) {
    if (this.closed) {
      socket.destroy();
      throw transportError();
    }
    if (socket.alpnProtocol === 'h2') {
      this.protocol = 'h2';
      this.session = this._startSession(socket);
      return;
    }
    this.protocol = 'http/1.1';
    this.spare.push(socket);
    socket.setTimeout(QUIET_MS, () => { if (this.spare.includes(socket)) socket.destroy(); });
    socket.once('close', () => { this.spare = this.spare.filter((other) => other !== socket); });
    this.agent = this._startAgent();
  }

  _startSession(socket) {
    const session = http2.connect(`https://${this.provider.authority}`, {
      createConnection: () => socket,
      settings: { enablePush: false },
    });
    const forget = () => { if (this.session === session) this.session = null; };
    session.lastData = Date.now();
    session.active = 0;
    session.on('error', () => {});
    session.on('close', forget);
    // Kapanmakta olan oturumda süren sorgular biter, yenileri başka bağlantıya gider.
    session.on('goaway', forget);
    session.setTimeout(IDLE_MS, () => { forget(); session.close(); });
    return session;
  }

  _startAgent() {
    const link = this;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 2, timeout: QUIET_MS });
    agent.createConnection = (options, callback) => {
      const ready = link.spare.pop();
      if (ready && !ready.destroyed) return ready;
      link._open(['http/1.1']).then((socket) => callback(null, socket), callback);
      return undefined;
    };
    return agent;
  }

  _drop(session) {
    if (this.session === session) this.session = null;
    if (!session.destroyed) session.destroy();
  }

  _viaSession(session, body, deadline) {
    return new Promise((resolve, reject) => {
      const { provider } = this;
      const startedAt = Date.now();
      const chunks = [];
      let size = 0;
      let status = 0;
      let done = false;
      let stream;

      const timer = setTimeout(() => {
        // Bu sürede oturumdan hiçbir şey gelmediyse oturum ölüdür.
        const err = timeoutError();
        err.transport = session.lastData < startedAt;
        fail(err);
      }, Math.max(1, deadline - Date.now()));
      timer.unref();
      const slow = setTimeout(() => this._probe(session, SLOW_MS), SLOW_MS);
      slow.unref();

      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(slow);
        session.active -= 1;
        // Boşta bekleyen oturum süreci açık tutmaz.
        if (!session.active && !session.destroyed) session.unref();
        if (err) { stream?.close(http2.constants.NGHTTP2_CANCEL); reject(err); } else resolve(data);
      };
      const fail = (err) => finish(err);

      session.active += 1;
      try {
        session.ref();
        stream = session.request({
          ':method': 'POST',
          ':scheme': 'https',
          ':authority': provider.authority,
          ':path': provider.path,
          accept: DNS_MESSAGE,
          'content-type': DNS_MESSAGE,
          'content-length': body.length,
        });
      } catch (err) {
        fail(transportError(err.message));
        return;
      }

      stream.on('response', (headers) => {
        session.lastData = Date.now();
        status = Number(headers[':status']);
      });
      stream.on('data', (chunk) => {
        session.lastData = Date.now();
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) fail(new Error(say('answer too large', 'yanıt çok büyük')));
        else chunks.push(chunk);
      });
      stream.on('end', () => {
        // Yanıt başlığı gelmeden biten akış, kopan bağlantıdır.
        if (!status) fail(transportError());
        else if (status !== 200) fail(new Error(`HTTP ${status}`));
        else finish(null, Buffer.concat(chunks));
      });
      stream.on('error', (err) => fail(transportError(err.message)));
      stream.on('close', () => fail(transportError()));
      stream.end(body);

      this._probe(session, QUIET_MS);
    });
  }

  /**
   * Bir süredir sessiz olan oturum yanıt veriyor mu? Vermiyorsa beklemeden bırakılır
   * ve sorular yeni bağlantıda yinelenir: kesintiden sonra eski bağlantının
   * toparlanması yenisini kurmaktan uzun sürer.
   */
  _probe(session, quietMs) {
    if (session.probing || session.destroyed || Date.now() - session.lastData < quietMs) return;
    session.probing = true;
    const timer = setTimeout(() => this._drop(session), PING_MS);
    timer.unref();
    try {
      session.ping((err) => {
        clearTimeout(timer);
        session.probing = false;
        if (!err) session.lastData = Date.now();
      });
    } catch {
      clearTimeout(timer);
      this._drop(session);
    }
  }

  /**
   * Node'un havuzu, bağlantıyı biz kurduğumuz için sınırını uygulayamıyor;
   * yoksa otuz soru otuz el sıkışması demek olurdu.
   */
  async _inTurn(task) {
    if (this.busy >= H1_PARALLEL) await new Promise((resolve) => { this.queue.push(resolve); });
    else this.busy += 1;
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) next(); else this.busy -= 1;
    }
  }

  _viaAgent(agent, body, deadline) {
    return new Promise((resolve, reject) => {
      const { provider } = this;
      const chunks = [];
      let size = 0;
      let done = false;

      const req = http.request({
        agent,
        host: provider.hostname,
        port: provider.port,
        path: provider.path,
        method: 'POST',
        headers: { accept: DNS_MESSAGE, 'content-type': DNS_MESSAGE, 'content-length': body.length },
      });
      const timer = setTimeout(() => fail(timeoutError()), Math.max(1, deadline - Date.now()));
      timer.unref();

      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) { req.destroy(); reject(err); } else resolve(data);
      };
      const fail = (err) => finish(err);

      req.on('response', (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          fail(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) fail(new Error(say('answer too large', 'yanıt çok büyük')));
          else chunks.push(chunk);
        });
        res.on('end', () => finish(null, Buffer.concat(chunks)));
        res.on('error', (err) => fail(transportError(err.message)));
      });
      req.on('error', (err) => {
        const failure = transportError(err.message);
        // Yeni kurulan bağlantıdaki hata sağlayıcının kendisine aittir.
        if (!req.reusedSocket) failure.fresh = true;
        fail(failure);
      });
      req.end(body);
    }).catch((err) => {
      if (err.fresh) err.transport = false;
      throw err;
    });
  }

  // ----------------------------------------------------------------- bağlantı

  /** TLS bağlantısı kurar: ilk adresle başlar, gecikirse ötekileri de dener; ilk biten kazanır. */
  async _open(protocols) {
    const addresses = this.provider.ips.length
      ? this.provider.ips
      : await this.bootstrap(this.provider.hostname);
    return new Promise((resolve, reject) => {
      let index = 0;
      let pending = 0;
      let done = false;
      let failure = null;
      let timer = null;

      const start = () => {
        clearTimeout(timer);
        if (done || index >= addresses.length) return;
        const address = addresses[index];
        index += 1;
        pending += 1;

        secureConnect(this.provider, address, protocols).then(
          (socket) => {
            pending -= 1;
            if (done) { socket.destroy(); return; }
            done = true;
            clearTimeout(timer);
            resolve(socket);
          },
          (err) => {
            pending -= 1;
            if (!failure || err.code === 'CERT') failure = err;
            if (done) return;
            if (index < addresses.length) start();
            else if (!pending) { done = true; reject(failure); }
          },
        );

        if (index < addresses.length) {
          timer = setTimeout(start, SECOND_ADDRESS_MS);
          timer.unref();
        }
      };
      start();
    });
  }

  /** Açık bağlantıları bırakır; sonraki soru yenisini kurar. */
  reset() {
    if (this.session) this._drop(this.session);
    if (this.agent) { this.agent.destroy(); this.agent = null; }
    for (const socket of this.spare) socket.destroy();
    this.spare = [];
  }

  close() {
    this.closed = true;
    this.reset();
  }
}

/**
 * El sıkışması engellenen sitelerdeki gibi bölünerek gider: sağlayıcının adını
 * okuyabilen süzgeç bağlantıyı kesebilir ya da saniyelerce bekletebilir.
 *
 * @returns {Promise<tls.TLSSocket>} el sıkışması bitmiş bağlantı
 */
function secureConnect(provider, address, protocols) {
  return new Promise((resolve, reject) => {
    let raw = null;
    let secure = null;
    let done = false;

    const timer = setTimeout(() => fail(timeoutError()), HANDSHAKE_MS);
    timer.unref();

    const fail = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secure?.destroy();
      raw?.destroy();
      reject(connectError(err));
    };
    const onClose = () => fail(resetError());

    const secureOver = (socket) => {
      raw = socket;
      if (done) { socket.destroy(); return; }
      socket.on('error', fail);
      socket.once('close', onClose);

      secure = tls.connect({
        socket,
        // Sertifika bu ada göre denetlenir; IP adresiyle verilen sunucuya ad gönderilmez.
        host: provider.hostname,
        servername: net.isIP(provider.hostname) ? undefined : provider.hostname,
        ALPNProtocols: protocols,
        ca: testRoots || undefined,
      });
      secure.allowHalfOpen = false;
      secure.on('error', fail);
      secure.once('close', onClose);
      secure.once('secureConnect', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.removeListener('close', onClose);
        secure.removeListener('close', onClose);
        resolve(secure);
      });
    };

    // Geç yüklenir: tünel → bağlantı → ad çözme → bu dosya.
    require('../proxy/tunnel')
      .connectForTls({ host: address, port: provider.port, methods: strategies.DEFAULT_ORDER })
      .then(secureOver, fail);
  });
}

// ------------------------------------------------------------------ yardımcılar

const described = new Map();
/** Yalnızca sınamalar için: yerel sunucunun sertifikası. */
let testRoots = null;

/** Sağlayıcı kimliğini bağlanılacak adrese çevirir; geçersizse null. */
function describe(id, customUrl) {
  const preset = DOH_PROVIDERS[id];
  if (!preset) return null;
  const address = id === 'custom' ? String(customUrl || '').trim() : preset.url;
  if (!address) return null;

  const key = `${id}|${address}`;
  if (described.has(key)) return described.get(key);
  if (described.size > 50) described.clear();

  let parsed = null;
  try { parsed = new URL(address); } catch { /* aşağıda bildirilir */ }
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname) {
    log.warn('doh', 'The custom encrypted DNS address is invalid; it must start with https://');
    described.set(key, null);
    return null;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 443;
  const provider = {
    key,
    id,
    name: id === 'custom' ? hostname : preset.name,
    hostname,
    port,
    authority: parsed.host,
    path: (parsed.pathname || '/') + parsed.search,
    ips: net.isIP(hostname) ? [hostname] : [...preset.ips],
  };
  described.set(key, provider);
  return provider;
}

/** RFC 8484: kimlik 0 verilir, yanıtı çağıran eşler. */
function encode(question) {
  return dnsPacket.encode({
    type: 'query',
    id: 0,
    flags: dnsPacket.RECURSION_DESIRED,
    questions: [{ type: question.type, name: question.name }],
  });
}

/** Yanıt sorulan soruya mı ait ve kullanılabilir mi? */
function check(data, question) {
  let packet;
  try {
    packet = dnsPacket.decode(data);
  } catch {
    throw new Error(say('unreadable answer', 'yanıt okunamadı'));
  }
  const asked = packet.questions?.[0];
  const same = packet.type === 'response' && asked
    && String(asked.name).toLowerCase().replace(/\.$/, '') === question.name
    && String(asked.type).toUpperCase() === question.type;
  if (!same) throw new Error(say('answer to another question', 'yanıt başka bir soruya ait'));

  // Yalnızca bu ikisi gerçek cevaptır; SERVFAIL ve REFUSED sağlayıcının sorunudur.
  if (packet.rcode !== 'NOERROR' && packet.rcode !== 'NXDOMAIN') {
    throw new Error(say(`provider returned ${packet.rcode}`, `sağlayıcı ${packet.rcode} döndü`));
  }
  return packet;
}

function within(promise, deadline) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutError()), Math.max(1, deadline - Date.now()));
    timer.unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function timeoutError() {
  return Object.assign(new Error(say('timeout', 'süre doldu')), { code: 'ETIMEDOUT' });
}

const cutText = () => say('connection cut', 'bağlantı kesildi');

function resetError() {
  return Object.assign(new Error(cutText()), { code: 'ECONNRESET' });
}

function transportError(message) {
  return Object.assign(new Error(message || cutText()), { transport: true });
}

/** Bağlantı kurulurken oluşan hata; sertifika hataları ayrıca adlandırılır. */
function connectError(err) {
  const code = String(err.code || '');
  if (/CERT|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return Object.assign(new Error(say('certificate not accepted', 'sertifika doğrulanamadı')), { code: 'CERT' });
  }
  const reset = code === 'ECONNRESET' || /socket hang up|disconnected before secure/i.test(err.message || '');
  return Object.assign(new Error(reset ? cutText() : (err.message || say('no connection', 'bağlanılamadı'))), {
    code: reset ? 'ECONNRESET' : (code || 'ECONNFAILED'),
    transport: true,
  });
}

module.exports = new DohClient();
module.exports.__test = { describe, check, encode, trust: (roots) => { testRoots = roots; } };
