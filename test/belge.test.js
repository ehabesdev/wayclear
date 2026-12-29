'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const html = require('../src/main/proxy/html');

const PAGE = 'https://ornek.test/yol/sayfa';
const HEAD = '<script>X</script>';

async function run(input, { size = 0, selectors, gap = 0, buffer = false } = {}) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const parts = size ? Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size)) : [bytes];
  const frames = [];
  const source = gap
    ? Readable.from((async function* slow() { for (const part of parts) { yield part; await new Promise((r) => { setTimeout(r, gap); }); } }()), { objectMode: false })
    : Readable.from(parts, { objectMode: false });
  const out = [];
  const times = [];
  for await (const chunk of html.rewrite(source, {
    head: HEAD,
    pageUrl: PAGE,
    selectors,
    isBlocked: (url) => /reklam/.test(url),
    onFrame: (host) => frames.push(host),
  })) { out.push(chunk); times.push(Date.now()); }
  const all = Buffer.concat(out);
  return { text: buffer ? all : all.toString(), frames, times };
}

test('betik head etiketinin hemen ardına girer', async () => {
  const cases = [
    ['<!doctype html><html><head><title>a</title></head>', '<!doctype html><html><head>§<title>a</title></head>'],
    ['<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\n<HTML lang="tr">\n<HEAD profile="a>b"><t>', '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\n<HTML lang="tr">\n<HEAD profile="a>b">§<t>'],
    ['<!-- <head> --><html><head>', '<!-- <head> --><html><head>§'],
    ['<!--[if IE]><html class="ie"><![endif]--><html><head><meta>', '<!--[if IE]><html class="ie"><![endif]--><html><head>§<meta>'],
    ['<!doctype html><title>başsız</title>', '<!doctype html>§<title>başsız</title>'],
    ['<!doctype html><html><body>x', '<!doctype html><html>§<body>x'],
    ['<!doctype html><header>x</header>', '<!doctype html>§<header>x</header>'],
    ['düz metin sayfası', '§düz metin sayfası'],
    ['', '§'],
    ['\ufeff<!doctype html><html><head>x', '\ufeff<!doctype html><html><head>§x'],
  ];
  for (const [input, expected] of cases) {
    for (const size of [0, 1, 7]) {
      const { text } = await run(input, { size });
      assert.equal(text, expected.replace('§', HEAD), `${input} (${size})`);
    }
  }
});

test('baytlar korunur: windows-1254 sayfa bozulmaz', async () => {
  const page = Buffer.concat([Buffer.from('<html><head></head><body>'), Buffer.from([0xfe, 0xf0, 0xfd, 0xdd, 0xde, 0xd0]), Buffer.from('</body>')]);
  const { text } = await run(page, { size: 3, buffer: true });
  assert.ok(text.includes(Buffer.from([0xfe, 0xf0, 0xfd, 0xdd, 0xde, 0xd0])));
});

test('reklam etiketleri sökülür, diğerleri aynen kalır', async () => {
  const page = `<html><head></head><body>
<script src="https://cdn.test/iyi.js"></script><script async src='https://cdn.test/reklam.js?a=1&amp;b=2'></script>
<img width=1 src=//cdn.test/reklam.gif><img src="/kendi.png" alt="a > b">
<iframe src="https://oynatici.test/e/1" allowfullscreen></iframe><iframe data-src="//tembel.test/x"></iframe>
<iframe src="https://reklam.test/kutu"></iframe><script>var a = '<b>';</script></body>`;
  for (const size of [0, 1, 5, 40]) {
    const { text, frames } = await run(page, { size });
    assert.ok(text.includes('<script src="https://cdn.test/iyi.js"></script>'));
    assert.ok(text.includes("<script async hidden data-blocked-src='https://cdn.test/reklam.js?a=1&amp;b=2'></script>"));
    assert.ok(text.includes('<img width=1 hidden data-blocked-src=//cdn.test/reklam.gif>'));
    assert.ok(text.includes('<img src="/kendi.png" alt="a > b">'));
    assert.ok(text.includes('<iframe hidden data-blocked-src="https://reklam.test/kutu">'));
    assert.deepEqual([...new Set(frames)], ['oynatici.test', 'tembel.test']);
    assert.equal(text.replace(HEAD, '').replaceAll(' hidden data-blocked-src', ' src'), page);
  }
});

test('HTML süzgeç kuralı eşleşen betiği siler', async () => {
  const { text } = await run('<html><head></head><script>kotu_sayac()</script><script>iyi()</script>', {
    selectors: [['script', ['kotu_sayac']]], size: 9,
  });
  assert.equal(text, `<html><head>${HEAD}</head><script>iyi()</script>`);
});

test('yavaş sayfada ilk parça bekletilmez', async () => {
  const started = Date.now();
  const { text, times } = await run('<html><head><title>a</title></head><body>bir iki üç', { size: 30, gap: 700 });
  assert.ok(text.includes(HEAD));
  assert.ok(times[0] - started < 300, `ilk parça ${times[0] - started} ms`);
});

test('head gelmeden takılan sayfada en geç yarım saniyede yerleştirilir', async () => {
  const started = Date.now();
  const { text, times } = await run('<!doctype html><html lang="tr"', { size: 25, gap: 1200 });
  assert.equal(text.replace(HEAD, ''), '<!doctype html><html lang="tr"');
  assert.ok(times[0] - started < 700, `${times[0] - started} ms`);
});

test('karakter kodlaması bulunur', () => {
  const at = (text) => Buffer.from(text, 'latin1');
  assert.equal(html.charsetOf('text/html; charset=UTF-8', at('')), 'utf-8');
  assert.equal(html.charsetOf('text/html', at('<html><meta charset=windows-1254>')), 'windows-1254');
  assert.equal(html.charsetOf('text/html', at('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-9">')), 'iso-8859-9');
  assert.equal(html.charsetOf('text/html', at('<html>')), null);
  assert.equal(html.charsetOf('text/html', Buffer.from([0xff, 0xfe, 0x3c, 0])), 'utf-16');
});

test('güvenlik politikası korunur, yalnızca bize izin eklenir', () => {
  const options = { nonce: 'N1', endpoint: 'https://ornek.test/abc/' };
  const relax = (value) => html.relaxPolicy(value, options);
  assert.equal(relax('script-src \'self\''), 'script-src \'self\' \'nonce-N1\'');
  assert.equal(relax('script-src \'unsafe-inline\' \'self\'; style-src \'unsafe-inline\''), 'script-src \'unsafe-inline\' \'self\'; style-src \'unsafe-inline\'');
  assert.equal(relax('script-src \'unsafe-inline\' \'nonce-a\''), 'script-src \'unsafe-inline\' \'nonce-a\' \'nonce-N1\'');
  assert.equal(relax('default-src \'none\'; img-src *'),
    'default-src \'none\'; img-src *; script-src-elem \'nonce-N1\'; style-src-elem \'nonce-N1\'; connect-src https://ornek.test/abc/');
  assert.equal(relax('default-src https:'), 'default-src https:; script-src-elem https: \'nonce-N1\'; style-src-elem https: \'nonce-N1\'');
  assert.equal(relax('connect-src https://api.test'), 'connect-src https://api.test https://ornek.test/abc/');
  assert.equal(relax('frame-ancestors \'none\', script-src a.test'), 'frame-ancestors \'none\', script-src a.test \'nonce-N1\'');
  assert.equal(relax('upgrade-insecure-requests'), 'upgrade-insecure-requests');
});
