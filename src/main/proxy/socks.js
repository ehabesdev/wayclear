'use strict';

const net = require('node:net');
const { EventEmitter } = require('node:events');

const tunnel = require('./tunnel');
const eventlog = require('./eventlog');
const upstream = require('./upstream');
const rules = require('../rules/engine');
const policy = require('../rules/policy');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Yerel SOCKS5 sunucusu (RFC 1928).
 *
 * HTTP proxy neden yetmez
 * Windows'un "sistem proxy'si" ayarı yalnızca WinINET/WinHTTP kullanan
 * uygulamalara işliyor — tarayıcılar ve Chromium tabanlı programlar. Kendi ağ
 * yığınını kuran uygulamalar (oyun istemcileri, masaüstü sohbet uygulamaları,
 * indirme araçları) o ayarı hiç görmüyor. Bunların büyük kısmının ayarlarında
 * "HTTP proxy" alanı yok ama "SOCKS5" alanı var. Bu sunucu tam o boşluğu
 * kapatıyor: kullanıcı uygulamanın ayarına 127.0.0.1:1080 yazıyor ve trafik
 * bizim engel aşma yolumuza giriyor.
 *
 * Sağladıkları
 *   1. Ad çözümlemesi BİZDE yapılıyor (SOCKS5h davranışı). Uygulama alan adını
 *      gönderiyor, biz şifreli çözümleyiciyle asıl adresi buluyoruz. Sağlayıcı
 *      DNS'i devrede olsa bile uygulama engel sayfasına gitmiyor.
 *   2. TLS ClientHello parçalanıyor — SNI'ye bakan engel aşılıyor.
 *   3. Site başına tanımlı harici proxy zinciri aynen geçerli.
 *
 * Kapsam dışı
 * MITM yok. SOCKS5'te istek gövdesi görülmüyor ve zaten bu sunucunun işi
 * erişim, reklam filtresi değil. Reklam filtresi HTTP proxy yolunda kalıyor.
 *
 * Güvenlik
 * Yalnızca geri döngüye bağlanıyor. Dışarı açılırsa makine herkese açık bir
 * proxy hâline gelir; bu yüzden geri döngü dışı istemciler ayrıca reddediliyor
 * (dinleme adresi yanlış yapılandırılsa bile ikinci bir bariyer kalsın diye).
 */

const VERSION = 0x05;

const AUTH_NONE = 0x00;
const AUTH_UNACCEPTABLE = 0xFF;

const CMD_CONNECT = 0x01;

const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

// RFC 1928 §6 yanıt kodları
const REP_OK = 0x00;
const REP_FAILURE = 0x01;
const REP_NOT_ALLOWED = 0x02;
const REP_NET_UNREACHABLE = 0x03;
const REP_HOST_UNREACHABLE = 0x04;
const REP_REFUSED = 0x05;
const REP_CMD_UNSUPPORTED = 0x07;
const REP_ATYP_UNSUPPORTED = 0x08;

/** El sıkışma bu süre içinde bitmezse bağlantı düşürülür. */
const HANDSHAKE_TIMEOUT_MS = 20_000;

/** El sıkışma tamponu bu boyutu aşarsa istemci protokol konuşmuyor demektir. */
const MAX_HANDSHAKE_BYTES = 8192;

class SocksServer extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.server = null;
    this.running = false;
    /** Açık bağlantılar: kapanışta elle kesilmezse `close()` süresiz bekler. */
    this.sessions = new Map();   // soket → { host, port, startedAt, role }
    this.counters = {
      requests: 0, tunneled: 0, denied: 0, refused: 0, errors: 0,
    };
  }

  async start() {
    if (this.running) return { ok: true, alreadyRunning: true };

    const config = store.get().socks;
    this.counters = { requests: 0, tunneled: 0, denied: 0, refused: 0, errors: 0 };

    const server = net.createServer((socket) => this._onConnection(socket));
    server.on('error', (err) => {
      this.counters.errors += 1;
      log.error('socks', err);
    });

    const listened = await new Promise((resolve) => {
      const onError = (err) => resolve({ ok: false, error: describeListenError(err, config) });
      server.once('error', onError);
      server.listen(config.listenPort, config.listenHost, () => {
        server.removeListener('error', onError);
        resolve({ ok: true });
      });
    });

    if (!listened.ok) {
      server.close();
      return listened;
    }

    this.server = server;
    this.running = true;
    log.info('socks', `Listening on ${config.listenHost}:${config.listenPort}`);
    this.emit('state', this.status());
    return { ok: true };
  }

  async stop() {
    for (const socket of this.sessions.keys()) socket.destroy();
    this.sessions.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      server.close();
      // Kapanış hiçbir koşulda uygulamayı kilitlememeli.
      await Promise.race([
        new Promise((resolve) => server.once('close', resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }

    if (this.running) log.info('socks', 'Stopped');
    this.running = false;
    this.emit('state', this.status());
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  status() {
    const config = store.get().socks;
    return {
      running: this.running,
      host: config.listenHost,
      port: config.listenPort,
      sessions: this.sessions.size,
      counters: { ...this.counters },
    };
  }

  // ------------------------------------------------------------- el sıkışma

  _onConnection(socket) {
    // Hata dinleyicisi her şeyden önce: el sıkışma sırasında oluşan bir hata
    // dinleyicisiz kalırsa yakalanmamış istisnaya dönüşüp süreci düşürür.
    socket.on('error', () => socket.destroy());

    /**
     * Geri döngü dışı istemci reddi.
     *
     * Dinleme adresi 127.0.0.1 olduğu sürece buraya kimse gelemez. Yine de
     * duruyor: ayar yanlışlıkla 0.0.0.0 yapılırsa makine internete açık bir
     * proxy hâline gelirdi ve bunun sessizce olması kabul edilemez.
     */
    if (!isLoopback(socket.remoteAddress)) {
      this.counters.denied += 1;
      log.warn('socks', `Refused a connection from ${socket.remoteAddress}`);
      socket.destroy();
      return;
    }

    this.sessions.set(socket, { host: null, port: 0, startedAt: Date.now(), role: 'client' });
    socket.once('close', () => this.sessions.delete(socket));

    const session = {
      socket,
      stage: 'greeting',
      buffer: Buffer.alloc(0),
    };

    const timer = setTimeout(() => {
      if (session.stage !== 'done') {
        log.debug('socks', 'Handshake timed out');
        socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    session.timer = timer;

    const onData = (chunk) => {
      session.buffer = Buffer.concat([session.buffer, chunk]);

      // Tek TCP parçasında hem selamlama hem istek gelebilir; bu yüzden
      // ilerleme durana kadar döngüde işliyoruz.
      let progressed = true;
      while (progressed && session.stage !== 'done') {
        progressed = this._advance(session);
      }

      if (session.stage === 'done') {
        /**
         * Sıra önemli: önce durdur, sonra dinleyiciyi kaldır.
         *
         * `data` dinleyicisini kaldırmak akışı otomatik durdurmuyor — akış
         * "akan" kipte kalıyor ve sonraki paketler dinleyicisi olmadan yayılıp
         * KAYBOLUYOR. Tünelin ilk baytları böyle eksiliyordu. `pause()` akışı
         * duraklatıyor, `pipe()` sonradan kendisi devam ettiriyor.
         */
        socket.pause();
        socket.removeListener('data', onData);
        clearTimeout(timer);
        return;
      }

      /**
       * Sınır yalnızca el sıkışma TAMAMLANMAMIŞKEN geçerli.
       *
       * Baştan bakılsaydı, selamlama + istek + erken veriyi tek yazımda
       * gönderen bir istemci (yaygın) sırf verisi büyük diye kesilirdi. Burada
       * artık kesin: bu kadar bayt birikti ve hâlâ geçerli bir istek çıkmadı.
       */
      if (session.buffer.length > MAX_HANDSHAKE_BYTES) {
        log.debug('socks', 'Oversized handshake, closing');
        socket.destroy();
      }
    };

    socket.on('data', onData);
  }

  /**
   * El sıkışmayı bir adım ilerletir.
   * @returns {boolean} bir adım tamamlandıysa true (döngü devam etsin)
   */
  _advance(session) {
    if (session.stage === 'greeting') return this._readGreeting(session);
    if (session.stage === 'request') return this._readRequest(session);
    return false;
  }

  /** VER | NMETHODS | METHODS... */
  _readGreeting(session) {
    const buffer = session.buffer;
    if (buffer.length < 2) return false;

    if (buffer[0] !== VERSION) {
      // SOCKS4 ya da tamamen başka bir protokol. Sessizce kapatmak yerine
      // günlüğe yazıyoruz; yanlış porta bağlanan uygulamayı bulmak zor oluyor.
      log.debug('socks', `Unsupported version: 0x${buffer[0].toString(16)}`);
      session.stage = 'done';
      session.socket.destroy();
      return false;
    }

    const count = buffer[1];
    if (buffer.length < 2 + count) return false;

    const methods = buffer.subarray(2, 2 + count);
    session.buffer = buffer.subarray(2 + count);

    if (!methods.includes(AUTH_NONE)) {
      // Kimlik doğrulama istemiyoruz: sunucu yalnızca geri döngüye bağlıdır.
      session.stage = 'done';
      session.socket.end(Buffer.from([VERSION, AUTH_UNACCEPTABLE]));
      return false;
    }

    session.socket.write(Buffer.from([VERSION, AUTH_NONE]));
    session.stage = 'request';
    return true;
  }

  /** VER | CMD | RSV | ATYP | DST.ADDR | DST.PORT */
  _readRequest(session) {
    const buffer = session.buffer;
    if (buffer.length < 4) return false;

    if (buffer[0] !== VERSION) {
      session.stage = 'done';
      session.socket.destroy();
      return false;
    }

    const command = buffer[1];
    const type = buffer[3];

    let host = null;
    let consumed = 0;

    if (type === ATYP_IPV4) {
      if (buffer.length < 10) return false;
      host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
      consumed = 10;
    } else if (type === ATYP_DOMAIN) {
      // Uzunluk baytı henüz gelmemiş olabilir. Kontrol edilmezse `buffer[4]`
      // `undefined` dönüyor, aritmetik `NaN`'a düşüyor, karşılaştırma sessizce
      // false çıkıyor ve akış `readUInt16BE(NaN)` ile çöküyordu. El sıkışmayı
      // bayt bayt gönderen istemcilerde her seferinde oluyor.
      if (buffer.length < 5) return false;
      const length = buffer[4];
      if (buffer.length < 5 + length + 2) return false;
      host = buffer.subarray(5, 5 + length).toString('utf8');
      consumed = 5 + length + 2;
    } else if (type === ATYP_IPV6) {
      if (buffer.length < 22) return false;
      const parts = [];
      for (let i = 4; i < 20; i += 2) parts.push(buffer.readUInt16BE(i).toString(16));
      host = parts.join(':');
      consumed = 22;
    } else {
      session.stage = 'done';
      this._reply(session.socket, REP_ATYP_UNSUPPORTED);
      session.socket.end();
      return false;
    }

    const port = buffer.readUInt16BE(consumed - 2);
    // İstekten sonra gelen baytlar istemcinin erken gönderdiği veri; hedefe
    // aktarılmalı, yoksa ilk paket (çoğu zaman ClientHello) kaybolur.
    session.pending = buffer.subarray(consumed);
    session.stage = 'done';

    this.counters.requests += 1;

    if (command !== CMD_CONNECT) {
      /**
       * BIND ve UDP ASSOCIATE desteklenmiyor.
       *
       * BIND'i neredeyse hiçbir modern uygulama kullanmıyor. UDP ASSOCIATE
       * ise gerçek bir eksik ama ölçüldü: bu ağda UDP çıkışı zaten açık
       * (STUN yanıt veriyor), yani sesli görüşme SOCKS5'e ihtiyaç duymadan
       * çalışıyor. Sessizce başarısız olmaktansa açık kod dönüyoruz —
       * uygulama böylece doğrudan bağlanmaya geri düşebiliyor.
       */
      log.debug('socks', `Unsupported command: 0x${command.toString(16)} (${host}:${port})`);
      this.counters.refused += 1;
      this._reply(session.socket, REP_CMD_UNSUPPORTED);
      session.socket.end();
      return false;
    }

    this._connect(session, host, port);
    return false;
  }

  // ------------------------------------------------------------------ tünel

  _connect(session, host, port) {
    const clientSocket = session.socket;
    const record = this.sessions.get(clientSocket);
    if (record) { record.host = host; record.port = port; }

    // Tarayıcı vekiliyle aynı kurallar.
    const verdict = policy.evaluate({ host, at: Date.now() });
    if (!verdict.allow) {
      this.counters.denied += 1;
      this._reply(clientSocket, REP_NOT_ALLOWED);
      clientSocket.end();
      this._report({ action: 'denied', host, url: `socks://${host}:${port}`, detail: verdict.reason });
      return;
    }

    const site = rules.siteFor(host);
    const via = upstream.upstreamForSite(site);

    const track = (serverSocket) => {
      this.sessions.set(serverSocket, {
        host, port, startedAt: Date.now(), role: 'origin',
        via: via ? via.name : null,
      });
      serverSocket.once('close', () => this.sessions.delete(serverSocket));
    };

    tunnel.open({ host, port, via, clientSocket })
      .then((serverSocket) => {
        this.counters.tunneled += 1;
        track(serverSocket);
        this._reply(clientSocket, REP_OK, serverSocket.localAddress, serverSocket.localPort);

        // El sıkışmasının bölünmesi ve yeniden denenmesi HTTP yoluyla aynı;
        // ortak gövde tunnel.js'te.
        tunnel.join({
          clientSocket, serverSocket, host, port, via, head: session.pending, onServer: track,
        });

        this._report({ action: 'tunnel', host, url: `socks://${host}:${port}`, site, via: via?.name || null });
      })
      .catch((err) => {
        this.counters.errors += 1;
        log.debug('socks', `No tunnel to ${host}:${port}: ${err.message}`);
        if (!clientSocket.destroyed) {
          this._reply(clientSocket, replyCodeFor(err));
          clientSocket.end();
        }
        this._report({ action: 'error', host, url: `socks://${host}:${port}`, detail: err.message, code: err.code });
      });
  }

  /** VER | REP | RSV | ATYP | BND.ADDR | BND.PORT */
  _reply(socket, code, address, port) {
    if (socket.destroyed) return;

    let head;
    if (address && net.isIPv4(address)) {
      head = Buffer.from([VERSION, code, 0x00, ATYP_IPV4, ...address.split('.').map(Number)]);
    } else if (address && net.isIPv6(address)) {
      const raw = Buffer.alloc(16);
      const groups = expandIpv6(address);
      for (let i = 0; i < 8; i += 1) raw.writeUInt16BE(groups[i], i * 2);
      head = Buffer.concat([Buffer.from([VERSION, code, 0x00, ATYP_IPV6]), raw]);
    } else {
      // Adres bilinmiyorsa 0.0.0.0 gönderilir; RFC bunu bekliyor ve
      // istemcilerin tamamı bu alanı yok sayıyor.
      head = Buffer.from([VERSION, code, 0x00, ATYP_IPV4, 0, 0, 0, 0]);
    }

    const tail = Buffer.alloc(2);
    tail.writeUInt16BE(Number(port) || 0);
    socket.write(Buffer.concat([head, tail]));
  }

  /**
   * Olaylar HTTP proxy'siyle aynı günlüğe yazılıyor. Kullanıcı açısından
   * "hangi adrese gidildi" sorusunun cevabı, trafiğin hangi kapıdan girdiğine
   * göre değişmemeli.
   */
  _report(event) {
    const site = event.site ? { id: event.site.id, host: event.site.host } : null;
    const enriched = { ...event, site, transport: 'socks', at: Date.now() };
    this.emit('request', enriched);
    eventlog.record({ ...enriched, attributedTo: null });
  }
}

// ------------------------------------------------------------------- yardımcı

function isLoopback(address) {
  if (!address) return false;
  const clean = address.replace(/^::ffff:/i, '');
  return clean === '127.0.0.1' || clean === '::1' || clean.startsWith('127.');
}

/** Bağlantı hatasını RFC 1928 yanıt koduna çevirir. */
function replyCodeFor(err) {
  const code = err?.code || '';
  if (code === 'ECONNREFUSED') return REP_REFUSED;
  if (code === 'ENETUNREACH') return REP_NET_UNREACHABLE;
  if (code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return REP_HOST_UNREACHABLE;
  return REP_FAILURE;
}

/** "::1" gibi kısaltılmış IPv6'yı sekiz sayıya açar. */
function expandIpv6(address) {
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':').filter(Boolean) : [];
  const right = tail ? tail.split(':').filter(Boolean) : [];
  const middle = new Array(8 - left.length - right.length).fill('0');
  const all = address.includes('::') ? [...left, ...middle, ...right] : address.split(':');
  return all.slice(0, 8).map((part) => parseInt(part || '0', 16) || 0);
}

function describeListenError(err, config) {
  if (err.code === 'EADDRINUSE') {
    return say(
      `Port ${config.listenPort} is used by another program. Choose another one in the settings.`,
      `${config.listenPort} numaralı bağlantı noktasını başka bir program kullanıyor. Ayarlardan başka bir numara seçin.`,
    );
  }
  if (err.code === 'EACCES') {
    return say(`Windows does not allow port ${config.listenPort}.`, `Windows ${config.listenPort} numaralı bağlantı noktasına izin vermiyor.`);
  }
  return err.message;
}

module.exports = new SocksServer();
