'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { load, dataDir } = require('./ortam');

const store = load('core/store');
const lists = load('rules/filterlists');
const blocker = load('rules/blocker');
const fetcher = load('net/fetch');
load('net/netwatch').isOnline = () => true;   // indirme taklit edilir, gerçek ağ kopsa da sonuç değişmez

/** İndirme taklidi: adres → metin, işlev ya da hata. */
let web = {};
let asked = [];
fetcher.fetchText = async (url, { etag } = {}) => {
  asked.push(url);
  const found = typeof web[url] === 'function' ? web[url]({ etag }) : web[url];
  if (found === undefined) throw Object.assign(new Error('HTTP 404'), { status: 404 });
  if (found instanceof Error) throw found;
  if (found === 304) return { status: 304, text: '', etag, finalUrl: url };
  return { status: 200, text: found, etag: '"1"', finalUrl: url };
};

const rules = (count, tag = 'r') => Array.from({ length: count }, (_, i) => `||${tag}${i}.reklam.test^`).join('\n');
const only = (...ids) => store.patch({
  filterLists: lists.definitions().map((item) => ({ id: item.id, enabled: ids.includes(item.id), custom: item.custom, url: item.custom ? item.url : undefined, name: item.name })),
});
const urlOf = (id) => lists.definitions().find((item) => item.id === id);
const blocked = (host) => Boolean(blocker.match({ url: `https://${host}/a.js`, type: 'script', pageUrl: 'https://sayfa.test/' }));

beforeEach(() => {
  web = {};
  asked = [];
  fs.rmSync(path.join(dataDir, 'filters'), { recursive: true, force: true });
  lists.__test.state.clear();
  store.patch({ filterLists: [] });
});

test('önceki sürümün liste ayarı bugünkü listelere çevrilir', async () => {
  store.patch({ filterLists: [
    { id: 'easylist', url: 'https://eski.test/easylist.txt', enabled: false, lastUpdated: 5 },
    { id: 'easylist-turkey', url: 'https://eski.test/tr.txt', enabled: false },
    { id: 'adguard-popups', url: 'https://eski.test/19.txt', enabled: true },
    { id: 'abpindo-plus', url: 'https://eski.test/x.txt', enabled: true },
    { id: 'ozel-1', name: 'Benim', url: 'https://benim.test/liste.txt', enabled: true, custom: true },
  ] });
  const now = Object.fromEntries(lists.definitions().map((item) => [item.id, item]));
  assert.equal(now.easylist.enabled, false, 'kullanıcının seçimi korunur');
  assert.match(now.easylist.url, /ublockorigin/, 'adres programdan gelir');
  assert.equal(now['adguard-turkish'].enabled, false, 'Türkçe listenin seçimi yenisine taşınır');
  assert.equal(now['adguard-popups'].enabled, false, 'yanlış tanıtılan liste kapalı başlar');
  assert.equal(now['abpindo-plus'], undefined);
  assert.equal(now['ozel-1'].url, 'https://benim.test/liste.txt');
  assert.equal(now['ublock-filters'].enabled, true);

  await lists.warmUp();
  const saved = store.get().filterLists;
  assert.deepEqual(saved.find((item) => item.id === 'easylist'), { id: 'easylist', enabled: false });
  assert.equal(saved.some((item) => item.id === 'abpindo-plus'), false);

  // Bundan sonra seçim kullanıcınındır.
  await lists.setEnabled('adguard-popups', true);
  assert.equal(urlOf('adguard-popups').enabled, true);
  await lists.updateAll();   // açılışta başlayan arka plan güncellemesi bitsin
});

test('liste indirilir, ek dosyaları yerine konur ve kurallar uygulanır', async () => {
  only('ublock-filters');
  const { url } = urlOf('ublock-filters');
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  web[url] = `! Title: deneme\n||ana.reklam.test^\n!#include ek-1.txt\n!#include https://baska.test/yabanci.txt\n`;
  web[`${base}ek-1.txt`] = '||ek.reklam.test^\n!#include ek-2.txt\n';
  web[`${base}ek-2.txt`] = '||derin.reklam.test^\n!#include ek-3.txt\n';
  web[`${base}ek-3.txt`] = '||cok-derin.reklam.test^\n';
  web['https://baska.test/yabanci.txt'] = '||yabanci.reklam.test^\n';

  const result = await lists.updateAll();
  assert.deepEqual(result.updated, ['ublock-filters']);
  assert.equal(blocked('ana.reklam.test'), true);
  assert.equal(blocked('ek.reklam.test'), true);
  assert.equal(blocked('derin.reklam.test'), true);
  assert.equal(blocked('cok-derin.reklam.test'), false, 'en çok iki kat ek dosya');
  assert.equal(blocked('yabanci.reklam.test'), false, 'başka sunucudan ek dosya alınmaz');
  assert.equal(asked.includes('https://baska.test/yabanci.txt'), false);

  const row = lists.summary().lists.find((item) => item.id === 'ublock-filters');
  assert.equal(row.network, 3);
  assert.equal(lists.health().ok, true);
});

test('asıl adres çalışmazsa yedek adres kullanılır', async () => {
  only('easylist');
  const { url, mirrors } = urlOf('easylist');
  web[url] = new Error('ECONNRESET');
  web[mirrors[0]] = rules(30);
  const result = await lists.updateAll();
  assert.deepEqual(result.updated, ['easylist']);
  assert.equal(blocked('r7.reklam.test'), true);
});

test('liste yerine gelen web sayfası ve boşalmış liste reddedilir, eskisi kalır', async () => {
  only('peter-lowe');
  const { url } = urlOf('peter-lowe');
  web[url] = rules(1500);
  await lists.updateAll();
  assert.equal(blocked('r1499.reklam.test'), true);

  web[url] = '<!DOCTYPE html><html><body>Bakımdayız</body></html>';
  let result = await lists.updateAll({ force: true });
  assert.deepEqual(result.failed, ['peter-lowe']);
  web[url] = rules(3);
  result = await lists.updateAll({ force: true });
  assert.deepEqual(result.failed, ['peter-lowe']);

  assert.equal(blocked('r1499.reklam.test'), true, 'eski liste yerinde');
  const row = lists.summary().lists.find((item) => item.id === 'peter-lowe');
  assert.equal(row.failures, 2);
  assert.ok(row.retryAt > Date.now() + 20 * 60_000, 'bekleme süresi katlanır');
  assert.equal(lists.health().failing[0].id, 'peter-lowe');

  // Bekleme süresi dolmadan kendiliğinden yeniden denenmez.
  asked = [];
  await lists.updateAll();
  assert.deepEqual(asked, []);
});

test('değişmeyen liste yeniden indirilmez ve derlenmez', async () => {
  only('peter-lowe');
  const { url } = urlOf('peter-lowe');
  let seenEtag = null;
  web[url] = ({ etag }) => { seenEtag = etag; return etag ? 304 : rules(40); };
  await lists.updateAll();
  const engine = blocker._lists.network;

  const result = await lists.updateAll({ force: true });
  assert.equal(seenEtag, '"1"');
  assert.deepEqual(result.updated, []);
  assert.equal(blocker._lists.network, engine, 'aynı derleme kullanılmaya devam eder');
});

test('liste açıp kapatmak ötekileri yeniden indirmez', async () => {
  only('peter-lowe');
  web[urlOf('peter-lowe').url] = rules(40, 'a');
  web[urlOf('easylist').url] = rules(40, 'b');
  await lists.updateAll();
  assert.equal(blocked('b1.reklam.test'), false);

  asked = [];
  await lists.setEnabled('easylist', true);
  assert.deepEqual(asked, [urlOf('easylist').url]);
  assert.equal(blocked('a1.reklam.test') && blocked('b1.reklam.test'), true);

  asked = [];
  await lists.setEnabled('easylist', false);
  assert.deepEqual(asked, []);
  assert.equal(blocked('b1.reklam.test'), false);
  assert.equal(blocked('a1.reklam.test'), true);
});

test('kullanıcı kendi listesini ekler ve siler; şifresiz adres kabul edilmez', async () => {
  only();
  web['https://benim.test/liste.txt'] = rules(25, 'k');
  assert.throws(() => lists.add({ url: 'http://benim.test/liste.txt' }), /https/);
  await lists.add({ url: 'https://benim.test/liste.txt', name: 'Benim listem' });
  assert.throws(() => lists.add({ url: 'https://benim.test/liste.txt' }), /already been added/);
  assert.equal(blocked('k3.reklam.test'), true);

  const mine = lists.definitions().find((item) => item.custom);
  assert.equal(mine.name, 'Benim listem');
  assert.throws(() => lists.remove('easylist'), /you added/);
  await lists.remove(mine.id);
  assert.equal(blocked('k3.reklam.test'), false);
  assert.equal(lists.definitions().some((item) => item.custom), false);
});

test('aynı anda gelen güncelleme istekleri sırayla koşar', async () => {
  only('peter-lowe');
  let running = 0;
  let most = 0;
  web[urlOf('peter-lowe').url] = () => { running += 1; most = Math.max(most, running); running -= 1; return rules(40); };
  await Promise.all([lists.updateAll({ force: true }), lists.updateAll({ force: true }), lists.updateAll()]);
  assert.equal(most, 1);
  assert.equal(lists.summary().updating, false);
});
