'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const dns = require('node:dns');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const dnsPacket = require('dns-packet');

const doh = require('./doh');
const DnsCache = require('./cache');
const direct = require('../proxy/direct');
const rules = require('../rules/engine');
const schedule = require('../rules/schedule');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

const RCODE_NXDOMAIN = 3;
const RCODE_SERVFAIL = 2;
const DEFAULT_UDP_SIZE = 512;

/**
 * dns-packet, yanıt kodunu bayrakların alt dört bitinde taşır.
 * Yukarı akıştan gelen kodu birebir aktarmak zorundayız: aksi hâlde bir
 * SERVFAIL/REFUSED yanıtı istemciye "böyle bir kayıt yok" (NOERROR) gibi
 * görünür ve istemci başka bir çözümleyici denemek yerine hatayı kabullenir.
 */
const RCODES = {
  NOERROR: 0,
  FORMERR: 1,
  SERVFAIL: 2,
  NXDOMAIN: 3,
  NOTIMP: 4,
  REFUSED: 5,
};

/**
 * HTTPS/SVCB kaydının dns-packet'teki adı.
 *
 * Kütüphane bu türü tanımıyor ve `UNKNOWN_65` olarak veriyor. Dikkat: 'HTTPS'
 * dizesiyle kodlamaya çalışmak sessizce qtype 0 üretiyor (ölçüldü) — doğru
 * ad her iki yönde de bu.
 */
const HTTPS_RECORD = 'UNKNOWN_65';

/**
 * Yerel DNS sunucusu (UDP + TCP).
 *
 * Sistem çözümleyicisi buraya yönlendirilir. Gelen her sorgu:
 *   1. Kural motoruna sorulur (izinli / kullanıcı sitesi / engelli)
 *   2. Önbelleğe bakılır
 *   3. DoH üzerinden şifreli olarak çözülür
 *   4. Hat o adresi kesiyorsa yanıt programı bize yönlendirir (bkz. proxy/direct.js)
 *
 * Şifreli çözümleme, sağlayıcının düz DNS yanıtlarını değiştirmesini engeller —
 * erişim kolaylaştırma özelliğinin dayandığı nokta budur.
 */
class DnsServer extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.udp = null;
    this.tcp = null;
    this.udp6 = null;   // ::1 — isteğe bağlı, IPv6 sızıntısını kapatır
    this.tcp6 = null;
    this.ipv6 = false;
    this.running = false;
    this.cache = new DnsCache();
    this.inflight = new Map();  // aynı soruyu paralel sormamak için
    this.tcpSockets = new Set(); // açık TCP oturumları — kapanışta kesilmeli
    this.sweepTimer = null;
    this.awaited = new Map();   // deneme adı → geldiğini bildiren işlev (bkz. isAsked)
    this.counters = { queries: 0, blocked: 0, cached: 0, errors: 0, pinned: 0, strippedHttps: 0 };
  }

  async start() {
    if (this.running) return { ok: true, alreadyRunning: true };

    const config = store.get().dns;
    this.cache.configure({
      maxEntries: config.cacheMaxEntries,
      minTtl: config.minTtl,
      maxTtl: config.maxTtl,
    });

    try {
      await this._startUdp(config.listenHost, config.listenPort);
      await this._startTcp(config.listenHost, config.listenPort);
    } catch (err) {
      await this.stop();
      const friendly = describeBindError(err, config.listenPort);
      log.error('dns', `Server could not be started: ${err.message}`);
      return { ok: false, error: friendly };
    }

    /**
     * IPv6 geri döngüsünde de dinlenir.
     *
     * Bağdaştırıcının IPv6 çözümleyicilerini açık bırakırsak Windows onları
     * tercih edip bizi tümden baypas edebiliyor. Sistem katmanı bu yüzden IPv6
     * DNS'ini `::1`'e çeviriyor; burada da karşılığını açmamız gerek.
     *
     * Zorunlu değil: IPv6'nın kapalı olduğu makinelerde bağlanma başarısız olur
     * ve IPv4 ile devam ederiz.
     */
    if (config.listenHost === '127.0.0.1') {
      try {
        await this._startUdp('::1', config.listenPort, 'udp6');
        await this._startTcp('::1', config.listenPort, true);
        this.ipv6 = true;
      } catch (err) {
        this.ipv6 = false;
        log.warn('dns', `IPv6 loopback unavailable, continuing with IPv4: ${err.message}`);
      }
    }

    this.running = true;
    this.sweepTimer = setInterval(() => {
      const removed = this.cache.sweep();
      if (removed) log.debug('dns', `Removed ${removed} expired cache entries`);
    }, 60_000);

    log.info('dns', `Listening on ${config.listenHost}:${config.listenPort} (UDP+TCP${this.ipv6 ? ', ::1 too' : ''})`);
    this.emit('state', this.status());
    return { ok: true };
  }

  _startUdp(host, port, type = 'udp4') {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type, reuseAddr: true });
      // Bağlanma başarısız olursa soket açık kalırdı; port kullanımdayken
      // her yeniden deneme bir tutamak daha sızdırırdı.
      const onError = (err) => {
        socket.removeAllListeners();
        try { socket.close(); } catch { /* zaten kapalı */ }
        reject(err);
      };

      socket.once('error', onError);
      socket.on('message', (message, rinfo) => {
        this._handleQuery(message, DEFAULT_UDP_SIZE)
          .then((response) => {
            if (response) socket.send(response, rinfo.port, rinfo.address);
          })
          .catch((err) => log.error('dns', `UDP handling failed: ${err.message}`));
      });

      socket.bind(port, host, () => {
        socket.removeListener('error', onError);
        socket.on('error', (err) => log.error('dns', `UDP socket error: ${err.message}`));
        if (type === 'udp6') this.udp6 = socket;
        else this.udp = socket;
        resolve();
      });
    });
  }

  _startTcp(host, port, isV6 = false) {
    return new Promise((resolve, reject) => {
      // Büyük yanıtlar (TC bayrağı sonrası) TCP'den gelir; bu yol olmazsa
      // bazı alan adları hiç çözülmez.
      //
      // Eşzamanlılık notu: bu dinleyici async ve içinde bekleme var, dolayısıyla
      // ardışık istekler geldiğinde birden fazla kopyası aynı anda `buffer`
      // üzerinde çalışabilir. Güvenli olmasının nedeni, bir mesajın tampondan
      // ÇIKARILMASININ tamamen eşzamanlı olması: `subarray` ile tüketme, ilk
      // `await`ten önce bitiyor. Araya giren bir kopya ya mesajı hiç görmüyor
      // ya da tamamen tüketilmiş hâlini görüyor; ikili okuma olmuyor.
      //
      // Görünür tek etki, yanıtların soruların sırasından farklı dönebilmesi.
      // Bu DNS/TCP'de yasal (RFC 7766): istemciler yanıtı sıraya değil, mesaj
      // kimliğine göre eşler.
      const server = net.createServer((socket) => {
        // Açık TCP oturumları izlenmezse `server.close()` onların kapanmasını
        // sonsuza kadar bekler; uygulama kapanamaz ve port 53 bağlı kalır.
        this.tcpSockets.add(socket);
        socket.once('close', () => this.tcpSockets.delete(socket));

        let buffer = Buffer.alloc(0);
        socket.on('data', async (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          // TCP DNS: her mesajın önünde 2 baytlık uzunluk var.
          while (buffer.length >= 2) {
            const length = buffer.readUInt16BE(0);
            if (buffer.length < length + 2) break;
            const message = buffer.subarray(2, length + 2);
            buffer = buffer.subarray(length + 2);
            try {
              const response = await this._handleQuery(message, 65535);
              if (response && !socket.destroyed) {
                const prefix = Buffer.alloc(2);
                prefix.writeUInt16BE(response.length, 0);
                socket.write(Buffer.concat([prefix, response]));
              }
            } catch (err) {
              log.error('dns', `TCP handling failed: ${err.message}`);
            }
          }
        });
        socket.on('error', () => socket.destroy());
        socket.setTimeout(10_000, () => socket.destroy());
      });

      const onError = (err) => { server.removeAllListeners(); reject(err); };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        server.on('error', (err) => log.error('dns', `TCP server error: ${err.message}`));
        if (isV6) this.tcp6 = server;
        else this.tcp = server;
        resolve();
      });
    });
  }

  // ------------------------------------------------------------------ sorgu

  async _handleQuery(message, maxResponseSize) {
    let query;
    try {
      query = dnsPacket.decode(message);
    } catch {
      return null;  // bozuk paket, sessizce düş
    }

    const question = query.questions?.[0];
    if (!question) return null;

    const name = String(question.name || '').toLowerCase();
    const type = question.type;
    const arrived = this.awaited.get(name);
    if (arrived) {
      arrived();
      return this._encode(this._responseFrom(query, question, { rcode: 'NXDOMAIN' }), maxResponseSize);
    }
    this.counters.queries += 1;

    // İstemcinin kabul ettiği UDP boyutunu EDNS OPT kaydından öğren.
    const opt = (query.additionals || []).find((r) => r.type === 'OPT');
    const clientUdpSize = opt?.udpPayloadSize || maxResponseSize;
    const sizeLimit = Math.max(maxResponseSize, Math.min(clientUdpSize, 4096));

    const decision = rules.dnsDecision(name);
    const startedAt = Date.now();

    try {
      /**
       * --- HTTPS/SVCB (tip 65) ---------------------------------------------
       *
       * Soru doğrudan bu türse yukarı akışa hiç sormuyoruz: boş ama başarılı
       * bir yanıt dönüyoruz (NOERROR, sıfır cevap). Tarayıcı bunu "bu sunucu
       * HTTP/3 anons etmiyor" diye okuyup TCP'ye düşüyor — yani proxy'mizin
       * ve parçalamanın kapsadığı yola.
       *
       * Önbellekten ÖNCE duruyor: hem gereksiz ağ turu olmuyor hem de
       * önbelleğe karışık politikayla bir kayıt girmiyor.
       */
      if (type === HTTPS_RECORD && store.get().dns.stripHttpsRecords) {
        this.counters.strippedHttps += 1;
        this._report({ name, type, action: 'stripped', ms: 0, site: decision.site });
        return this._encode({
          type: 'response',
          id: query.id,
          flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
          questions: query.questions,
          answers: [],
        }, sizeLimit);
      }

      /**
       * --- zamanlı erişim ---------------------------------------------------
       *
       * Kural yalnızca proxy katmanında uygulansaydı, proxy ayarını görmeyen
       * uygulamalar kuraldan etkilenmez ve özellik sessizce yarım çalışırdı.
       * Ad çözümlemesi her yoldan geçtiği için kapsama burada tamamlanıyor.
       *
       * Önbellekten önce duruyor: pencere kapandığında önbellekteki bir yanıt
       * kuralı baypas etmemeli.
       */
      const timed = schedule.evaluate({ host: name, at: Date.now() });
      if (timed && !timed.allow) {
        this.counters.blocked += 1;
        this._report({ name, type, action: 'blocked', ms: 0, site: decision.site, detail: timed.reason });
        return this._buildBlockedResponse(query, question, sizeLimit);
      }

      // --- engellendi -------------------------------------------------------
      if (decision.action === 'block') {
        this.counters.blocked += 1;
        this._report({ name, type, action: 'blocked', ms: 0, site: null });
        return this._buildBlockedResponse(query, question, sizeLimit);
      }

      const leading = type === 'A' || type === 'AAAA' ? direct.leads(name) : false;
      const respond = async (packet) => this._encode(
        this._responseFrom(query, question, await leading ? direct.lead(question, packet) : packet), sizeLimit,
      );

      // --- sabit IP ---------------------------------------------------------
      if (decision.action === 'pin') {
        this.counters.pinned += 1;
        this._report({ name, type, action: 'pinned', ms: 0, site: decision.site, detail: decision.ip });
        return await respond(pinnedPacket(question, decision.ip));
      }

      // --- önbellek ---------------------------------------------------------
      if (store.get().dns.cacheEnabled) {
        const cached = this.cache.get(name, type);
        if (cached) {
          this.counters.cached += 1;
          this._report({ name, type, action: 'cached', ms: 0, site: decision.site });
          return await respond(cached);
        }
      }

      // --- DoH --------------------------------------------------------------
      const resolved = await this._resolveOnce(name, type);
      const ms = Date.now() - startedAt;

      if (store.get().dns.cacheEnabled) this.cache.set(name, type, resolved);

      this._report({ name, type, action: 'resolved', ms, site: decision.site });

      return await respond(resolved);
    } catch (err) {
      this.counters.errors += 1;
      this._report({ name, type, action: 'error', ms: Date.now() - startedAt, site: decision.site, detail: err.message });
      log.warn('dns', `Lookup failed: ${name} (${type}): ${err.message}`);
      return this._encode({
        type: 'response',
        id: query.id,
        flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE | RCODE_SERVFAIL,
        questions: query.questions,
        answers: [],
      }, sizeLimit);
    }
  }

  /**
   * Windows adları gerçekten bize mi soruyor? Var olmayan bir ad sordurulur ve sorunun
   * buraya gelip gelmediğine bakılır; ayarın yerinde durması bunu göstermez, bir VPN ya
   * da ağın kendi DNS kaydı öne geçebilir.
   */
  async isAsked(timeoutMs = 3000) {
    for (let attempt = 0; attempt < 2 && this.running; attempt += 1) {
      const name = `${crypto.randomBytes(8).toString('hex')}.invalid`;
      let timer;
      const seen = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        this.awaited.set(name, () => resolve(true));
      });
      dns.lookup(name, () => {});
      const asked = await seen;
      clearTimeout(timer);
      this.awaited.delete(name);
      if (asked) return true;
    }
    return false;
  }

  /** Aynı anda gelen özdeş sorgular tek bir DoH isteğine indirgenir. */
  _resolveOnce(name, type) {
    const key = `${name}|${type}`;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const promise = doh.query({ name, type })
      .finally(() => this.inflight.delete(key));

    this.inflight.set(key, promise);
    return promise;
  }

  // ---------------------------------------------------------------- yanıtlar

  _responseFrom(query, question, resolved) {
    let flags = dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE;
    // Bilinmeyen/genişletilmiş kodlar SERVFAIL'e düşer — sessizce NOERROR
    // demektense "çözemedim" demek doğru olan.
    const rcode = RCODES[resolved.rcode];
    flags |= rcode === undefined ? RCODE_SERVFAIL : rcode;

    /**
     * Başka türden bir soruya gelen yanıtın içinde de HTTPS kaydı olabilir
     * (ek bölümde ya da CNAME zincirinin ucunda). Burası hem taze hem de
     * önbellekten gelen yanıtların ortak geçiş noktası, o yüzden eleme
     * ikisini birden kapsıyor.
     */
    const strip = store.get().dns.stripHttpsRecords;
    const clean = (records) => (strip
      ? (records || []).filter((record) => record.type !== HTTPS_RECORD)
      : (records || []));

    return {
      type: 'response',
      id: query.id,
      flags,
      questions: query.questions,
      answers: clean(resolved.answers),
      authorities: clean(resolved.authorities),
    };
  }

  _buildBlockedResponse(query, question, sizeLimit) {
    const config = store.get().dns;

    if (config.blockMode === 'nxdomain') {
      return this._encode({
        type: 'response',
        id: query.id,
        flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE | RCODE_NXDOMAIN,
        questions: query.questions,
        answers: [],
      }, sizeLimit);
    }

    // Boş adrese yönlendirme: bağlantı anında reddedilir, tarayıcı beklemez.
    const answers = [];
    if (question.type === 'A') {
      answers.push({ type: 'A', name: question.name, ttl: 300, data: '0.0.0.0' });
    } else if (question.type === 'AAAA') {
      answers.push({ type: 'AAAA', name: question.name, ttl: 300, data: '::' });
    }

    return this._encode({
      type: 'response',
      id: query.id,
      flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
      questions: query.questions,
      answers,
    }, sizeLimit);
  }

  /**
   * Paketi kodlar. Sınırı aşıyorsa TC bayrağıyla boş yanıt döner;
   * istemci aynı sorguyu TCP üzerinden tekrarlar.
   */
  _encode(packet, sizeLimit) {
    let encoded = dnsPacket.encode(packet);
    if (encoded.length <= sizeLimit) return encoded;

    return dnsPacket.encode({
      type: 'response',
      id: packet.id,
      flags: (packet.flags || 0) | dnsPacket.TRUNCATED_RESPONSE,
      questions: packet.questions,
      answers: [],
    });
  }

  _report(event) {
    this.emit('query', {
      ...event,
      site: event.site ? { id: event.site.id, host: event.site.host } : null,
      at: Date.now(),
    });
  }

  // ------------------------------------------------------------------ yaşam

  async stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    // Önce açık oturumları kes: bunlar durmadan `close()` tamamlanmaz.
    for (const socket of this.tcpSockets) socket.destroy();
    this.tcpSockets.clear();

    const tasks = [];
    for (const key of ['udp', 'udp6']) {
      const socket = this[key];
      if (!socket) continue;
      this[key] = null;
      tasks.push(new Promise((resolve) => socket.close(resolve)));
    }
    for (const key of ['tcp', 'tcp6']) {
      const server = this[key];
      if (!server) continue;
      this[key] = null;
      server.closeAllConnections?.();
      tasks.push(new Promise((resolve) => server.close(resolve)));
    }
    this.ipv6 = false;

    // Kapanış hiçbir koşulda uygulamayı kilitlememeli.
    await Promise.race([
      Promise.all(tasks).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    this.running = false;
    this.inflight.clear();
    log.info('dns', 'Server stopped');
    this.emit('state', this.status());
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  status() {
    const config = store.get().dns;
    return {
      running: this.running,
      host: config.listenHost,
      port: config.listenPort,
      provider: config.provider,
      counters: { ...this.counters },
      cache: this.cache.stats(),
      doh: doh.status(),
    };
  }
}

/** Kullanıcının elle yazdığı adres. Tür uyuşmuyorsa boş yanıt döner, istemci öteki türü sorar. */
function pinnedPacket({ name, type }, ip) {
  const fits = type === (ip.includes(':') ? 'AAAA' : 'A');
  return { rcode: 'NOERROR', answers: fits ? [{ type, name, ttl: 300, data: ip }] : [] };
}

/** Bağlama hatalarını kullanıcıya anlamlı cümleye çevirir. */
function describeBindError(err, port) {
  if (err.code === 'EADDRINUSE') {
    return say(
      `Port ${port} is used by another program, for example another DNS tool.`,
      `${port} numaralı bağlantı noktasını başka bir program kullanıyor; örneğin başka bir DNS aracı.`,
    );
  }
  if (err.code === 'EACCES') {
    return say(`Windows does not allow port ${port}.`, `Windows ${port} numaralı bağlantı noktasına izin vermiyor.`);
  }
  return err.message;
}

module.exports = new DnsServer();
