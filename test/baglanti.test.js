'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');

const { load, listen, fakeNames, wait } = require('./ortam');
const { startBlocker } = require('./engelleyici');
const certificateFor = require('./sertifika');

const tunnel = load('proxy/tunnel');
const dial = load('proxy/dial');
const dpistate = load('proxy/dpistate');
const store = load('core/store');
const log = load('core/logger');

const HOST = 'www.yasakli.test';
const NAME = 'yasakli.test';
let site;
let sitePort;
const opened = [];

before(async () => {
  fakeNames([HOST]);
  site = https.createServer(certificateFor(HOST), (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('connection', 'close');
      res.end(`merhaba ${Buffer.concat(chunks).length}`);
    });
  });
  sitePort = await listen(site);
});

after(() => {
  for (const item of opened) item.close();
  site.close();
  site.closeAllConnections();
});

beforeEach(() => {
  dpistate.clear();
  dial.__test.hopeless.clear();
  dial.__test.doubtful.clear();
  dial.__test.reported.clear();
});

async function blocker(options) {
  const item = await startBlocker({ name: NAME, target: sitePort, ...options });
  opened.push(item);
  return item;
}

/** Siteyi listeye ekler, işi bitince çıkarır. */
async function listed(access, run) {
  const added = store.addSite({ host: HOST });
  store.updateSite(added.site?.id || added.id, { access });
  try { await run(); } finally { store.removeSite(added.site?.id || added.id); }
}

/** Tünelin istemci ucunu taklit eder ve sayfayı ister. */
function fetchThrough(port, { body = '' } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const front = net.createServer(async (client) => {
      client.on('error', () => {});
      client.pause();
      try {
        const serverSocket = await tunnel.open({ host: HOST, port, via: null, clientSocket: client });
        tunnel.join({ clientSocket: client, serverSocket, host: HOST, port, via: null, head: null });
      } catch { client.destroy(); }
    });
    front.listen(0, '127.0.0.1', () => {
      const socket = tls.connect({
        host: '127.0.0.1', port: front.address().port, servername: HOST, rejectUnauthorized: false,
      });
      let text = '';
      const done = (error) => {
        front.close();
        socket.destroy();
        resolve({ ok: text.includes('merhaba'), text, error, ms: Date.now() - started });
      };
      socket.on('secureConnect', () => socket.write(
        `POST / HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      ));
      socket.on('data', (chunk) => { text += chunk; });
      socket.on('error', (err) => done(err.code));
      socket.on('close', () => done(text ? null : 'kapandı'));
      socket.setTimeout(25_000, () => done('zaman aşımı'));
    });
  });
}

test('engel yokken ilk yöntem yeterli, hiçbir şey öğrenilmez', async () => {
  const result = await fetchThrough(sitePort, { body: 'x'.repeat(300_000) });
  assert.equal(result.ok, true);
  assert.match(result.text, /merhaba 300000/);
  assert.deepEqual(dpistate.__test.network().hosts, {});
});

test('yalnızca ilk parçaya bakan engel aşılır', async () => {
  const wall = await blocker({ kind: 'ilk-parca' });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.deepEqual(wall.seen, ['kes', 'gecir']);
});

test('parçaları birleştiren engelde kendiliğinden başka yönteme geçilir', async () => {
  const wall = await blocker({ kind: 'birlestiren' });
  const first = await fetchThrough(wall.port);
  assert.equal(first.ok, true);
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir']);
  assert.equal(dpistate.pick(HOST), 'records');

  const second = await fetchThrough(wall.port);
  assert.equal(second.ok, true);
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir', 'gecir'], 'öğrenilen yöntem önce denenir');
});

test('kayıtları ayrı ayrı okuyan engelde de geçilir: sınır adın asıl bölümüne düşer', async () => {
  const wall = await blocker({ kind: 'her-kayit' });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir']);
});

test('listedeki siteye doğrudan bölerek gidilir', () => listed({}, async () => {
  const wall = await blocker({ kind: 'ilk-parca' });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.deepEqual(wall.seen, ['gecir']);
}));

test('bir adreste öğrenilen yöntem aynı ağdaki başka adreslerde de öne geçer', async () => {
  dpistate.remember('baska.test', 'records');
  assert.deepEqual(dial.methodsFor('hic-gorulmemis.test').slice(0, 2), ['none', 'records']);
  await listed({}, async () => assert.equal(dial.methodsFor(HOST)[0], 'records'));
});

test('bir sitede öğrenilen yöntemle sitenin öteki adresleri de açılır', async () => {
  dpistate.remember('www.engelli.test', 'records');
  assert.deepEqual(dial.methodsFor('resim.engelli.test').slice(0, 2), ['records', 'none']);
  assert.equal(dial.methodsFor('cokengelli.test')[0], 'none');
  dpistate.remember('duz.engelli.test', 'none');
  assert.equal(dial.methodsFor('duz.engelli.test')[0], 'none');
  assert.equal(dial.methodsFor('resim.engelli.test')[0], 'records');
});

test('bekletilen adres engelli sanılmaz', async () => {
  const wall = await blocker({ kind: 'sayan', refuse: 0, late: 1000 });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.ok(result.ms < 900, `${result.ms} ms`);
  assert.equal(dpistate.pick(HOST), 'header');
  await wait(1000);
  assert.deepEqual(dpistate.__test.network().hosts, {});
  assert.equal(dpistate.networkPick(), null);
});

test('yeni adresleri bekleten ağda listede olmayan adreslere de bölerek başlanır', () => {
  const now = Date.now;
  let shift = 0;
  Date.now = () => now() + shift;
  try {
    const first = () => dial.methodsFor('hic-gorulmemis.test').slice(0, 2);
    for (let i = 0; i < 20; i += 1) dpistate.noteLate(`ayni-anda${i}.test`);
    assert.deepEqual(first(), ['none', 'header'], 'aynı anda görülenler bir kez sayılır');
    shift += 60_000; dpistate.noteLate('sonra.test');
    shift += 60_000; dpistate.noteLate('daha-sonra.test');
    assert.deepEqual(first(), ['header', 'none']);
    assert.deepEqual(dpistate.__test.network().hosts, {}, 'adresler saklanmaz');
    shift += 15 * 24 * 60 * 60_000;
    assert.deepEqual(first(), ['none', 'header'], 'iki hafta sonra yeniden bakılır');
  } finally { Date.now = now; }
});

test('el sıkışmadan hemen sonra kesilen yöntem o adreste sona alınır', async () => {
  const wall = await blocker({ kind: 'ilk-parca', after: true });
  const first = await fetchThrough(wall.port);
  assert.equal(first.ok, false, 'istemciye yanıt gitmişti, bu bağlantı kurtarılamaz');
  assert.equal(dial.methodsFor(HOST).at(-1), 'none');

  const second = await fetchThrough(wall.port);
  assert.equal(second.ok, true);
  assert.deepEqual(wall.seen, ['kes', 'gecir']);
  assert.equal(dpistate.pick(HOST), 'header', 'yeniden başlatınca da hatırlanır');
});

test('paketi sessizce yutan engelde beklemeden sıradaki yöntem de denenir', async () => {
  const wall = await blocker({ kind: 'birlestiren', silent: true });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.ok(result.ms < 2 * dial.SILENCE_MS + 600, `${result.ms} ms`);
  assert.equal(dpistate.pick(HOST), 'records');
});

test('bölünmüş kaydı anlamayan sunucuda kayda dokunmayan yönteme geçilir', () => listed({}, async () => {
  dpistate.remember('baska.test', 'records');
  const wall = await blocker({ kind: 'uyari' });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.deepEqual(wall.seen, ['uyar', 'gecir']);
  assert.equal(dpistate.pick(HOST), 'header');
}));

test('hiçbir bölme kabul edilmezse en son olduğu gibi denenir', () => listed({}, async () => {
  const wall = await blocker({ kind: 'sayan', refuse: dial.methodsFor(HOST).length - 1 });
  const result = await fetchThrough(wall.port);
  assert.equal(result.ok, true);
  assert.equal(dpistate.pick(HOST), 'none');
  assert.equal(dpistate.networkPick(), null);
}));

test('her şeyi kesen engelde bağlantı kapanır, sonraki deneme kısa tutulur', async () => {
  const wall = await blocker({ kind: 'sayan' });
  const first = await fetchThrough(wall.port);
  assert.equal(first.ok, false);
  const tried = wall.seen.length;
  assert.equal(tried, dial.methodsFor('hic-gorulmemis.test').length);
  await fetchThrough(wall.port);
  assert.equal(wall.seen.length - tried, 2);
});

test('hiçbir yol geçmezse denenenler günlüğe yazılır, listede olmayan adresin adı yazılmaz', async (t) => {
  const lines = () => log.recent().filter(({ scope }) => scope === 'connection');
  const wall = await blocker({ kind: 'sayan' });
  log.setLevel('warn');
  t.after(() => log.setLevel('error'));
  await fetchThrough(wall.port);
  assert.equal(lines().length, 0);

  dial.__test.hopeless.clear();
  await listed({}, async () => {
    const order = dial.methodsFor(HOST);
    await fetchThrough(wall.port);
    await fetchThrough(wall.port);
    assert.equal(lines().length, 1);
    assert.ok(lines()[0].message.startsWith(HOST));
    assert.deepEqual(lines()[0].meta.tried, order.map((method) => `${method}: ECONNRESET`));
  });
});

test('sitede elle seçilen yöntem dışına çıkılmaz; kapalıyken bölünmez', async () => {
  await listed({ dpiStrategy: 'first-byte' }, async () => assert.deepEqual(dial.methodsFor(HOST), ['first-byte']));
  store.patch({ proxy: { tlsFragment: 'off' } });
  assert.deepEqual(dial.methodsFor(HOST), ['none']);
  store.patch({ proxy: { tlsFragment: 'listed' } });
  assert.deepEqual(dial.methodsFor(HOST), ['none']);
  store.patch({ proxy: { tlsFragment: 'always' } });
});

test('önce sunucunun konuştuğu protokol bekletilmez', async () => {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write('220 hazir\r\n');
    socket.on('data', (chunk) => socket.end(`aldim ${chunk}`));
  });
  const port = await listen(server);
  const front = net.createServer(async (client) => {
    const serverSocket = await tunnel.open({ host: HOST, port, via: null, clientSocket: client });
    tunnel.join({ clientSocket: client, serverSocket, host: HOST, port, via: null, head: null });
  });
  const frontPort = await listen(front);
  const started = Date.now();
  const text = await new Promise((resolve) => {
    const client = net.connect(frontPort, '127.0.0.1');
    let all = '';
    client.on('data', (chunk) => {
      all += chunk;
      if (all === '220 hazir\r\n') client.write('EHLO');
    });
    client.on('close', () => resolve(all));
  });
  assert.equal(text, '220 hazir\r\naldim EHLO');
  assert.ok(Date.now() - started < 1000);
  server.close();
  front.close();
});

test('istemci vazgeçerse hedefe giden bağlantı da kapanır', async () => {
  let open = 0;
  const server = net.createServer((socket) => {
    open += 1;
    socket.on('error', () => {});
    socket.on('close', () => { open -= 1; });
  });
  const port = await listen(server);
  const front = net.createServer(async (client) => {
    client.on('error', () => {});
    const serverSocket = await tunnel.open({ host: HOST, port, via: null, clientSocket: client });
    tunnel.join({ clientSocket: client, serverSocket, host: HOST, port, via: null, head: null });
  });
  const frontPort = await listen(front);
  const client = net.connect(frontPort, '127.0.0.1');
  await wait(200);
  assert.equal(open, 1);
  client.destroy();
  await wait(200);
  assert.equal(open, 0);
  server.close();
  front.close();
});

test('sunucu gönderip hemen kapatırsa yavaş okuyan da hepsini alır, sonra bağlantı kapanır', { timeout: 10_000 }, async () => {
  const big = crypto.randomBytes(3 * 1024 * 1024);
  const server = tls.createServer(certificateFor(HOST), (socket) => { socket.on('error', () => {}); socket.end(big); });
  const socket = await tunnel.connectForTls({ host: HOST, port: await listen(server) });
  const secure = tls.connect({ socket, servername: HOST, rejectUnauthorized: false });
  secure.allowHalfOpen = false;
  const chunks = [];
  secure.on('data', (chunk) => { chunks.push(chunk); if (chunks.length % 10 === 0) { secure.pause(); setTimeout(() => secure.resume(), 1); } });
  await new Promise((resolve) => { secure.on('close', resolve); });
  assert.equal(Buffer.concat(chunks).equals(big), true);
  assert.equal(socket.destroyed, true);
  server.close();
});

test('uygulamanın kendi TLS bağlantıları da aynı yoldan geçer', async () => {
  const wall = await blocker({ kind: 'birlestiren' });
  const socket = await tunnel.connectForTls({ host: HOST, port: wall.port, via: null });
  const secure = tls.connect({ socket, servername: HOST, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
  const text = await new Promise((resolve, reject) => {
    let all = '';
    secure.on('error', reject);
    secure.on('data', (chunk) => { all += chunk; });
    secure.on('end', () => resolve(all));
    secure.on('secureConnect', () => secure.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`));
  });
  assert.match(text, /merhaba 0/);
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir']);
});
