'use strict';

const { Duplex } = require('node:stream');

const upstream = require('./upstream');
const dial = require('./dial');
const strategies = require('./strategies');

/**
 * Ham tünel: HTTP CONNECT, SOCKS5 ve uygulamanın kendi TLS bağlantıları için
 * ortak gövde. Protokol bilmez; istemciye yanıt yazmak çağıranın işidir.
 */

const HELLO_TIMEOUT_MS = 3000;
const MAX_HELLO_BYTES = 64 * 1024;
/** Uzun süre sessiz kalan bağlantıyı (sohbet, WebSocket) modem düşürmesin. */
const KEEP_ALIVE_MS = 45_000;

/** Hedefe TCP bağlantısı açar. */
async function open({ host, port, via, clientSocket }) {
  const serverSocket = await upstream.connect({ host, port }, via);
  if (clientSocket && clientSocket.destroyed) {
    serverSocket.destroy();
    throw Object.assign(new Error('Client closed the connection'), { code: 'ABORTED' });
  }
  serverSocket.on('error', () => {});
  return serverSocket;
}

/**
 * İki ucu bağlar. İstemcinin ilk iletisi bir TLS el sıkışmasıysa hedefe
 * `dial.handshake` üzerinden gider; gerekirse orada yeni bir bağlantı açılır.
 *
 * @param {Buffer|null} options.head  istemciden protokol yanıtıyla birlikte gelen baytlar
 * @param {(socket: net.Socket) => void} [options.onServer]  hedefe giden bağlantı değişince
 * @param {(err: Error) => void} [options.onFail]
 * @param {string[]} [options.methods]  ayarlardaki sıra yerine denenecek yöntemler
 */
function join({ clientSocket, serverSocket, host, port, via, head, onServer, onFail, methods }) {
  let server = serverSocket;
  let joined = false;

  const abort = () => { server.destroy(); clientSocket.destroy(); };
  clientSocket.on('error', abort);
  clientSocket.on('close', () => { if (!joined) server.destroy(); });

  const pipe = (target, first) => {
    if (clientSocket.destroyed) { target.destroy(); return; }
    joined = true;
    if (target !== server) { server = target; onServer?.(target); }
    target.on('error', abort);
    // Kapanmadan önce gönderdiği son baytlar da istemciye ulaşır.
    target.on('close', () => {
      if (target.readableEnded && !clientSocket.writableFinished) clientSocket.once('finish', () => clientSocket.destroy());
      else clientSocket.destroy();
    });
    clientSocket.on('close', () => target.destroy());
    for (const end of [target, clientSocket]) end.setKeepAlive?.(true, KEEP_ALIVE_MS);
    if (first && first.length) target.write(first);
    target.pipe(clientSocket);
    clientSocket.pipe(target);
  };

  // Harici vekilde bölme yalnızca ona giden bacakta kalır, telde etkisizdir.
  if (via) { pipe(server, head); return; }

  let buffer = head && head.length ? head : Buffer.alloc(0);
  const timer = setTimeout(() => release(), HELLO_TIMEOUT_MS);

  const stop = () => {
    clearTimeout(timer);
    clientSocket.pause();
    clientSocket.removeListener('data', onClient);
    server.removeListener('readable', onServerFirst);
    server.removeListener('end', onServerEnd);
  };
  /** TLS değil ya da istemci konuşmuyor: olduğu gibi bağla. */
  const release = () => { stop(); pipe(server, buffer); };

  function onClient(chunk) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    inspect();
  }
  function inspect() {
    const needed = strategies.helloLength(buffer);
    if (needed === 0 || buffer.length > MAX_HELLO_BYTES) { release(); return; }
    if (needed > buffer.length) return;

    stop();
    dial.handshake({ host, port, hello: buffer, socket: server, methods }).then(
      ({ socket }) => pipe(socket, null),
      (err) => { clientSocket.destroy(); onFail?.(err); },
    );
  }
  /** Önce sunucunun konuştuğu protokoller (SSH, SMTP...) bekletilmez. */
  function onServerFirst() { if (server.readableLength) release(); }
  function onServerEnd() { stop(); clientSocket.destroy(); }

  server.on('readable', onServerFirst);
  server.on('end', onServerEnd);
  clientSocket.on('data', onClient);
  clientSocket.resume();
  if (buffer.length) inspect();
}

/**
 * Birbirine bağlı iki uçtan biri: birine yazılan ötekinden okunur. Node'un hazır
 * çifti (`duplexPair`), öteki uç kapandıysa yazmayı bitiremez ve açık kalır.
 */
class End extends Duplex {
  other = null;
  waiting = null;   // öteki uç okuyana kadar bekleyen yazma

  _read() { this._release(); }

  _write(chunk, _encoding, callback) {
    if (this.other.destroyed || this.other.push(chunk)) callback();
    else this.other.waiting = callback;
  }

  _final(callback) {
    if (!this.other.destroyed) this.other.push(null);
    callback();
  }

  _destroy(err, callback) {
    this._release();
    callback(err);
  }

  _release() {
    const next = this.waiting;
    this.waiting = null;
    next?.();
  }
}

/**
 * Uygulamanın kendi TLS bağlantıları için uç: `tls.connect({ socket })` ile
 * kullanılır, el sıkışma tünellerle aynı yoldan geçer. Üstteki TLS bağlantısında
 * `allowHalfOpen` kapatılmalı; yoksa sunucu kapattıktan sonra yarı açık kalır.
 */
async function connectForTls({ host, port, via, methods }) {
  const serverSocket = await open({ host, port, via });
  if (via) return serverSocket;

  const near = new End();
  const far = new End();
  near.other = far;
  far.other = near;
  near.remoteAddress = serverSocket.remoteAddress;
  near.on('error', () => {});
  far.on('error', () => {});
  near.once('close', () => far.destroy());
  // Düzgün biten bağlantıyı, son veriler okunduktan sonra TLS katmanı kapatır.
  far.once('close', () => {
    if (!far.writableFinished) near.destroy(Object.assign(new Error(`${host}: connection cut`), { code: 'ECONNRESET' }));
  });
  join({
    clientSocket: far, serverSocket, host, port, via, methods,
    onFail: (err) => near.destroy(err),
  });
  return near;
}

module.exports = { open, join, connectForTls };
