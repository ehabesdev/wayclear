'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const https = require('node:https');
const http2 = require('node:http2');
const dnsPacket = require('dns-packet');

const { load, listen, wait } = require('./ortam');
const { startBlocker } = require('./engelleyici');
const certificateFor = require('./sertifika');

const doh = load('dns/doh');
const store = load('core/store');
const dpistate = load('proxy/dpistate');
const dial = load('proxy/dial');
const { DOH_PROVIDERS } = load('rules/presets');

const identity = certificateFor('dns-a.test', 'dns-b.test');
const closers = [];

/** Yerel şifreli DNS sunucusu; davranışı `state` ile değiştirilir. */
async function startDns(address, { h1Only = false } = {}) {
  const state = { requests: 0, connections: 0, delay: 0, rcode: 0, status: 200, wrongName: false };
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.requests += 1;
      const [question] = dnsPacket.decode(Buffer.concat(chunks)).questions;
      const body = dnsPacket.encode({
        type: 'response',
        id: 0,
        flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE | state.rcode,
        questions: [state.wrongName ? { ...question, name: 'baska.test' } : question],
        answers: state.rcode ? [] : [{ type: 'A', name: question.name, ttl: 60, data: address }],
      });
      setTimeout(() => {
        res.writeHead(state.status, { 'content-type': 'application/dns-message' });
        res.end(body);
      }, state.delay);
    });
  };
  const server = h1Only
    ? https.createServer(identity, handler)
    : http2.createSecureServer({ ...identity, allowHTTP1: true }, handler);
  const sockets = new Set();
  server.on('connection', (socket) => {
    state.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  state.port = await listen(server);
  state.drop = () => { for (const socket of sockets) socket.destroy(); };
  state.open = () => sockets.size;
  closers.push(() => { state.drop(); server.close(); });
  return state;
}

/** Araya giren aktarıcı: açık bağlantıları kapatmadan dondurabilir (uyku, kopan ağ). */
async function startRelay(target) {
  const pairs = new Set();
  const relay = { connections: 0 };
  const server = net.createServer((client) => {
    relay.connections += 1;
    const pair = { frozen: false, client, remote: net.connect(target, '127.0.0.1') };
    pairs.add(pair);
    client.on('data', (chunk) => { if (!pair.frozen) pair.remote.write(chunk); });
    pair.remote.on('data', (chunk) => { if (!pair.frozen) client.write(chunk); });
    client.on('error', () => {});
    pair.remote.on('error', () => {});
    client.on('close', () => pair.remote.destroy());
    pair.remote.on('close', () => client.destroy());
  });
  relay.port = await listen(server);
  relay.freeze = () => { for (const pair of pairs) pair.frozen = true; };
  closers.push(() => { for (const pair of pairs) { pair.client.destroy(); pair.remote.destroy(); } server.close(); });
  return relay;
}

/** Sınama sağlayıcılarını tanımlar ve ayarlara yazar. */
function use(primaryPort, fallbackPort) {
  DOH_PROVIDERS['sinama-a'] = { id: 'sinama-a', name: 'A', url: `https://dns-a.test:${primaryPort}/dns-query`, ips: ['127.0.0.1'] };
  DOH_PROVIDERS['sinama-b'] = { id: 'sinama-b', name: 'B', url: `https://dns-b.test:${fallbackPort || 1}/dns-query`, ips: ['127.0.0.1'] };
  store.patch({ dns: { provider: 'sinama-a', fallbackProvider: fallbackPort ? 'sinama-b' : '', timeoutMs: 5000 } });
}

const ask = async (name = 'ornek.test') => {
  const started = Date.now();
  const packet = await doh.query({ name, type: 'A' });
  return { address: packet.answers[0]?.data, rcode: packet.rcode, ms: Date.now() - started };
};

before(() => doh.__test.trust([identity.cert]));
beforeEach(() => {
  doh.close();
  doh.reset();
  doh.latency.clear();
  dpistate.clear();
  dial.__test.hopeless.clear();
});
after(() => {
  doh.close();
  for (const close of closers) close();
});

test('HTTP/2 ile sorar ve bağlantıyı yeniden kullanır', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  assert.equal((await ask()).address, '10.0.0.1');
  assert.equal((await ask('ikinci.test')).address, '10.0.0.1');
  await Promise.all(Array.from({ length: 30 }, (_, i) => ask(`ad${i}.test`)));
  assert.equal(a.connections, 1);
  assert.equal(doh.status().protocols['sinama-a'], 'h2');
  assert.equal(doh.status().last, 'sinama-a');
  doh.close();
  await wait(100);
  assert.equal(a.open(), 0, 'kapanınca sunucudaki bağlantı da kapanır');
});

test('yalnızca HTTP/1.1 konuşan sağlayıcıda da çalışır, bağlantı açık kalır', async () => {
  const a = await startDns('10.0.0.1', { h1Only: true });
  use(a.port);
  for (let i = 0; i < 4; i += 1) assert.equal((await ask(`ad${i}.test`)).address, '10.0.0.1');
  assert.equal(a.connections, 1);
  assert.equal(doh.status().protocols['sinama-a'], 'http/1.1');
  await Promise.all(Array.from({ length: 12 }, (_, i) => ask(`birden${i}.test`)));
  assert.ok(a.connections <= 6, `${a.connections} bağlantı`);
});

test('olmayan ad hata değil, yanıttır', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  a.rcode = 3;
  assert.equal((await ask()).rcode, 'NXDOMAIN');
});

test('birincil hata verince yedek beklemeden sorulur', async () => {
  const a = await startDns('10.0.0.1');
  const b = await startDns('10.0.0.2');
  use(a.port, b.port);
  await ask('isinma.test');
  a.rcode = 2;
  const result = await ask();
  assert.equal(result.address, '10.0.0.2');
  assert.ok(result.ms < 300, `${result.ms} ms`);
  assert.equal(doh.status().last, 'sinama-b');
});

test('birincil gecikince yedek de sorulur, zaman aşımı beklenmez', async () => {
  const a = await startDns('10.0.0.1');
  const b = await startDns('10.0.0.2');
  use(a.port, b.port);
  a.delay = 2500;
  const result = await ask();
  assert.equal(result.address, '10.0.0.2');
  assert.ok(result.ms >= 250 && result.ms < 1200, `${result.ms} ms`);
});

test('üst üste hata veren sağlayıcı bir süre en son sorulur', async () => {
  const a = await startDns('10.0.0.1');
  const b = await startDns('10.0.0.2');
  use(a.port, b.port);
  a.status = 503;
  for (let i = 0; i < 3; i += 1) assert.equal((await ask(`ad${i}.test`)).address, '10.0.0.2');
  const before = a.requests;
  const result = await ask('sonraki.test');
  assert.equal(result.address, '10.0.0.2');
  assert.equal(a.requests, before, 'hata veren sağlayıcıya yeniden sorulmamalı');
  assert.equal(doh.status().failures['sinama-a'], 3);
});

test('başka soruya ait yanıt kabul edilmez', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  a.wrongName = true;
  await assert.rejects(ask(), /answer to another question/);
});

test('hiçbir sağlayıcı yanıt vermezse nedenleriyle hata döner', async () => {
  const a = await startDns('10.0.0.1');
  const b = await startDns('10.0.0.2');
  use(a.port, b.port);
  a.rcode = 2;
  b.status = 500;
  await assert.rejects(ask(), /A: provider returned SERVFAIL; B: HTTP 500/);
});

test('yanıt vermeyen açık bağlantı bırakılır, soru yenisinde yinelenir', async () => {
  const a = await startDns('10.0.0.1');
  const relay = await startRelay(a.port);
  use(relay.port);
  await ask('isinma.test');
  relay.freeze();
  // Uzun süre sessiz kalmış bağlantı gibi davransın.
  for (const link of doh.links.values()) link.session.lastData = 0;
  const result = await ask();
  assert.equal(result.address, '10.0.0.1');
  assert.ok(result.ms < 2500, `${result.ms} ms`);
  assert.equal(relay.connections, 2);
});

test('az önce kullanılmış bağlantı takılırsa da zaman aşımı beklenmez', async () => {
  const a = await startDns('10.0.0.1');
  const b = await startDns('10.0.0.2');
  const relay = await startRelay(a.port);
  use(relay.port, b.port);
  b.rcode = 5;   // yedek her soruyu geri çeviriyor
  await ask('isinma.test');
  relay.freeze();
  const result = await ask();
  assert.equal(result.address, '10.0.0.1');
  assert.ok(result.ms < 2300, `${result.ms} ms`);
  assert.equal(relay.connections, 2);
});

test('geç gelen yanıt, çalışan bağlantıyı bıraktırmaz', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  await ask('isinma.test');
  a.delay = 2400;
  const slow = ask('yavas.test');
  const result = await slow;
  assert.equal(result.address, '10.0.0.1');
  assert.ok(result.ms >= 2300, `${result.ms} ms`);
  assert.deepEqual([a.connections, a.requests], [1, 2]);
});

test('sunucunun kapattığı bağlantıdan sonra soru yeni bağlantıyla yanıtlanır', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  await ask('isinma.test');
  a.drop();
  await wait(50);
  const result = await ask();
  assert.equal(result.address, '10.0.0.1');
  assert.ok(result.ms < 500, `${result.ms} ms`);
  assert.equal(a.connections, 2);
});

test('sağlayıcının adı engelli olsa da sorulur, el sıkışması baştan bölünür', async () => {
  for (const wanted of [{ kind: 'ilk-parca' }, { kind: 'birlestiren' }, { kind: 'birlestiren', silent: true }]) {
    doh.close();
    const a = await startDns('10.0.0.1');
    const wall = await startBlocker({ ...wanted, name: 'dns-a.test', target: a.port });
    closers.push(wall.close);
    use(wall.port);
    const result = await ask();
    assert.equal(result.address, '10.0.0.1');
    assert.ok(result.ms < 1200, `${result.ms} ms`);
    assert.equal(wall.seen.at(-1), 'gecir');
  }
});

test('aynı anda gelen aynı soru tek istek olur', async () => {
  const a = await startDns('10.0.0.1');
  use(a.port);
  await Promise.all([ask('Tek.test'), ask('tek.test.'), ask('tek.test')]);
  assert.equal(a.requests, 1);
});

test('kullanıcının seçmediği sağlayıcıya sorulmaz', () => {
  store.patch({ dns: { provider: 'quad9', fallbackProvider: '' } });
  assert.deepEqual(doh.resolveProviders().map((p) => p.id), ['quad9']);
  store.patch({ dns: { provider: 'quad9', fallbackProvider: 'quad9' } });
  assert.deepEqual(doh.resolveProviders().map((p) => p.id), ['quad9']);
  store.patch({ dns: { provider: 'custom', customDohUrl: 'http://sifresiz.test/dns-query', fallbackProvider: '' } });
  assert.deepEqual(doh.resolveProviders().map((p) => p.id), ['cloudflare']);
  store.patch({ dns: { provider: 'custom', customDohUrl: 'https://[2001:db8::1]:8443/q?x=1', fallbackProvider: 'google' } });
  const [custom, google] = doh.resolveProviders();
  assert.deepEqual(
    [custom.hostname, custom.port, custom.authority, custom.path, custom.ips],
    ['2001:db8::1', 8443, '[2001:db8::1]:8443', '/q?x=1', ['2001:db8::1']],
  );
  assert.equal(google.id, 'google');
});
