'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns');

const { load, listen, fakeNames, wait } = require('./ortam');
const { startBlocker } = require('./engelleyici');
const certificateFor = require('./sertifika');

const direct = load('proxy/direct');
const dnsServer = load('dns/server');
const doh = load('dns/doh');
const dpistate = load('proxy/dpistate');
const dial = load('proxy/dial');
const probe = load('net/probe');
const policy = load('rules/policy');
const store = load('core/store');

const HOST = 'guncelleme.yasakli.test';
const REAL = ['192.0.2.7', '192.0.2.8'];
const { ports } = direct.__test;
const identity = certificateFor(HOST);
const names = { [HOST]: { A: REAL, AAAA: ['2001:db8::7'] } };
let resolver;
let site;
let sitePort;
let wall;
let denied = false;

const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((done) => { server.close(done); });
  return port;
};

before(async () => {
  fakeNames([HOST]);
  policy.register('sinama', () => (denied ? { allow: false, reason: 'sınama' } : null));
  doh.query = async ({ name, type }) => {
    const known = names[name];
    if (!known) return { rcode: 'NXDOMAIN', answers: [], authorities: [] };
    return { rcode: 'NOERROR', answers: (known[type] || []).map((data) => ({ type, name, ttl: 300, data })), authorities: [] };
  };
  site = https.createServer(identity, (_req, res) => { res.setHeader('connection', 'close'); res.end('merhaba'); });
  sitePort = await listen(site);
  wall = await startBlocker({ kind: 'birlestiren', name: 'yasakli.test', target: sitePort });
  const port = await freePort();
  store.patch({ dns: { listenPort: port } });
  assert.equal((await dnsServer.start()).ok, true);
  ports.own = await freePort();
});

beforeEach(async () => {
  // Node'un çözümleyicisi bekleme süresini önceki yanıtların hızına göre kısaltır.
  resolver = new dns.promises.Resolver({ timeout: 5000, tries: 1 });
  resolver.setServers([`127.0.0.1:${store.get().dns.listenPort}`]);
  ports.target = wall.port;
  wall.seen.length = 0;
  denied = false;
  dpistate.clear();
  dial.__test.hopeless.clear();
  probe.clear();
  assert.equal((await direct.start()).ok, true);
});

after(async () => {
  direct.stop();
  await dnsServer.stop();
  wall.close();
  site.close();
  site.closeAllConnections();
});

/** Siteyi listeye ekler, işi bitince çıkarır. */
async function listed(access, run) {
  const added = store.addSite({ host: 'yasakli.test' });
  const { id } = added.site || added;
  store.updateSite(id, { access });
  try { await run(id); } finally { store.removeSite(id); }
}

/** Ara sunucu ayarına bakmayan program: adresi sorar, oraya doğrudan bağlanır. */
function openPage(host = HOST) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: direct.ADDRESS, port: ports.own, servername: host, ca: identity.cert });
    let text = '';
    let certificate = null;
    socket.on('secureConnect', () => {
      certificate = socket.getPeerCertificate().raw.toString('base64');
      socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    });
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => resolve({ ok: text.includes('merhaba'), certificate }));
  });
}

test('kesilen adres programı bize yönlendirir, program siteyi kendi sertifikasıyla açar', () => listed({}, async () => {
  const answer = await resolver.resolve4(HOST, { ttl: true });
  assert.deepEqual(answer.map((entry) => entry.address), [direct.ADDRESS], 'gerçek adres de verilse Windows onu öne alır');
  assert.ok(answer.every((entry) => entry.ttl <= 10), 'kapatınca adresimiz bellekte uzun kalmamalı');
  await assert.rejects(resolver.resolve6(HOST), { code: 'ENODATA' }, 'IPv6 engelin çevresinden dolaşmamalı');

  const page = await openPage();
  assert.equal(page.ok, true);
  assert.equal(page.certificate, identity.cert.replace(/-----[^-]+-----|\s/g, ''));
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir'], 'yoklama kesildi, sonra ad bölünerek geçildi');
}));

test('kesilmeyen adresin yanıtı değişmez', () => listed({}, async () => {
  ports.target = sitePort;
  assert.deepEqual(await resolver.resolve4(HOST), REAL);
  assert.deepEqual(await resolver.resolve6(HOST), ['2001:db8::7']);
}));

test('ulaşılamayan adres kesiliyor sayılmaz', () => listed({}, async () => {
  ports.target = await freePort();
  assert.deepEqual(await resolver.resolve4(HOST), REAL);
}));

test('yanıt vermeyen hat da engeldir, program en çok bir iki saniye bekler', () => listed({}, async () => {
  const silent = await startBlocker({ kind: 'ilk-parca', name: 'yasakli.test', target: sitePort, silent: true });
  ports.target = silent.port;
  const started = Date.now();
  try { assert.equal((await resolver.resolve4(HOST))[0], direct.ADDRESS); } finally { silent.close(); }
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
}));

test('listede olmayan, dokunulmayacak ve olduğu gibi istenen adreslere karışılmaz', async () => {
  assert.deepEqual(await resolver.resolve4(HOST), REAL, 'listede yok');
  await listed({ mode: 'off' }, async () => assert.deepEqual(await resolver.resolve4(HOST), REAL, 'engeli aşma kapalı'));
  await listed({}, async () => {
    const before = store.get().allowlist;
    store.patch({ allowlist: [...before, '*.yasakli.test'] }, 'allowlist');
    try { assert.deepEqual(await resolver.resolve4(HOST), REAL, 'dokunulmayacaklar arasında'); } finally { store.patch({ allowlist: before }, 'allowlist'); }
    await assert.rejects(resolver.resolve4('yok.yasakli.test'), { code: 'ENOTFOUND' });
  });
  assert.deepEqual(wall.seen, [], 'bunlar için hat yoklanmaz');
});

test('bu ağda kesildiği öğrenilen adres listede olmasa da yönlendirilir', async () => {
  dpistate.remember(HOST, 'records');
  assert.equal((await resolver.resolve4(HOST))[0], direct.ADDRESS);
  assert.deepEqual(wall.seen, [], 'bilinen adres yeniden yoklanmaz');
  assert.equal((await openPage()).ok, true);
  probe.clear();
  store.patch({ proxy: { tlsFragment: 'listed' } });
  try { assert.deepEqual(await resolver.resolve4(HOST), REAL, 'ayar yalnızca listedeki siteler diyor'); } finally { store.patch({ proxy: { tlsFragment: 'always' } }); }
});

test('elle yazılan IP adresi yönlendirmede de korunur', () => listed({ mode: 'hosts', pinnedIp: '192.0.2.99' }, async () => {
  assert.deepEqual(await resolver.resolve4(HOST), [direct.ADDRESS]);
}));

test('kendi ara sunucusu olan siteye yoklamadan yönlendirilir', async () => {
  const added = store.addUpstream({ name: 'sınama', type: 'socks5', host: '127.0.0.1', port: 9 });
  const { id } = added.upstream || added;
  try {
    await listed({ mode: 'upstream', upstreamId: id }, async () => {
      assert.equal((await resolver.resolve4(HOST))[0], direct.ADDRESS);
      assert.deepEqual(wall.seen, []);
    });
  } finally { store.removeUpstream(id); }
});

test('adı okunamayan bağlantı kapatılır, zaman kuralı burada da geçerlidir', () => listed({}, async () => {
  const closed = (bytes) => new Promise((resolve) => {
    const socket = net.connect(ports.own, direct.ADDRESS, () => socket.write(bytes));
    socket.on('error', () => {});
    socket.on('close', () => resolve(true));
  });
  assert.equal(await closed('GET / HTTP/1.1\r\n\r\n'), true);
  denied = true;
  assert.equal((await openPage()).ok, false);
  assert.deepEqual(wall.seen, [], 'hedefe hiç gidilmedi');
}));

test('kapatınca yeni bağlantı alınmaz, yanıtlar eski hâline döner, süren bağlantı kesilmez', () => listed({}, async () => {
  assert.equal((await resolver.resolve4(HOST))[0], direct.ADDRESS);
  const socket = tls.connect({ host: direct.ADDRESS, port: ports.own, servername: HOST, ca: identity.cert });
  await new Promise((done, fail) => { socket.once('secureConnect', done); socket.once('error', fail); });
  const silent = net.connect(ports.own, direct.ADDRESS);
  silent.on('error', () => {});
  await new Promise((done) => { silent.once('connect', done); });
  await wait(50);

  direct.stop();
  await new Promise((done) => { if (silent.destroyed) done(); else silent.once('close', done); });
  assert.deepEqual(await resolver.resolve4(HOST), REAL);
  await assert.rejects(new Promise((done, fail) => { net.connect(ports.own, direct.ADDRESS, done).once('error', fail); }), { code: 'ECONNREFUSED' });
  const text = await new Promise((done) => { socket.once('data', (chunk) => done(String(chunk))); socket.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`); });
  assert.match(text, /200 OK/);
  socket.destroy();
}));

test('Windows adları bize sormuyorsa bu anlaşılır; deneme sorusu dışarı gitmez', async () => {
  const real = { lookup: dns.lookup, query: doh.query };
  const outside = [];
  doh.query = async ({ name }) => { outside.push(name); return { rcode: 'NXDOMAIN', answers: [] }; };
  try {
    dns.lookup = (name, done) => { resolver.resolve4(name).then(() => done(null), done); };
    assert.equal(await dnsServer.isAsked(500), true);
    dns.lookup = (_name, done) => done(new Error('başka sunucu yanıtladı'));
    assert.equal(await dnsServer.isAsked(100), false);
  } finally { dns.lookup = real.lookup; doh.query = real.query; }
  assert.deepEqual(outside, []);
});

test('bağlantı noktası doluysa nedeni söylenir, yanıtlar değişmez', () => listed({}, async () => {
  direct.stop();
  const other = net.createServer();
  await new Promise((done) => { other.listen(ports.own, direct.ADDRESS, done); });
  const result = await direct.start();
  assert.equal(result.ok, false);
  assert.match(result.error, /used by another program/);
  assert.deepEqual(await resolver.resolve4(HOST), REAL);
  await new Promise((done) => { other.close(done); });
}));
