'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { load } = require('./ortam');

const store = load('core/store');
const language = load('core/language');
const sitecheck = load('net/sitecheck');
const { SERVICES, serviceSummaries } = load('rules/services');
const { PRESETS, DOH_PROVIDERS, presetSummaries } = load('rules/presets');

const inTurkish = (run) => {
  store.patch({ ui: { language: 'tr' } });
  try { return run(); } finally { store.patch({ ui: { language: 'en' } }); }
};

test('program İngilizce başlar, Türkçe ayardan seçilir', () => {
  assert.equal(language.current(), 'en');
  assert.equal(language.say('Done', 'Tamam'), 'Done');
  assert.equal(inTurkish(() => language.say('Done', 'Tamam')), 'Tamam');
});

test('her site durumunun iki dilde de kendi anlatımı var', () => {
  const states = ['ok', 'moved', 'down', 'country', 'robot-check', 'no-site', 'cut', 'bad-certificate', 'unreachable'];
  for (const run of [(work) => work(), inTurkish]) {
    const titles = states.map((state) => run(() => sitecheck.text({ host: 'a.test', finalHost: 'b.test', state, similar: true })));
    assert.equal(new Set(titles.map(({ title }) => title)).size, states.length);
    for (const { title, detail } of titles) assert.doesNotMatch(`${title} ${detail}`, /undefined|\{\w+\}/);
  }
});

test('tablolardaki her metin iki dilde yazılmış', () => {
  const texts = [
    ...SERVICES.map((item) => item.description),
    ...PRESETS.flatMap((item) => [item.name, item.description]),
    ...Object.values(DOH_PROVIDERS).map((item) => item.note),
  ];
  for (const text of texts) assert.ok(text.en && text.tr, JSON.stringify(text));
  assert.notEqual(serviceSummaries()[0].description, inTurkish(() => serviceSummaries()[0].description));
  assert.notEqual(presetSummaries()[0].name, inTurkish(() => presetSummaries()[0].name));
});

test('arayüzün iki dili aynı metinleri taşır, hiçbiri çevrilmeden kalmamış', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'js', 'texts.js'), 'utf8'), { window, Object });
  const { en, tr } = window.Wayclear.TEXTS;

  const flat = (value, name = '') => (value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, item]) => flat(item, `${name}.${key}`))
    : [[name, value]]);
  const [english, turkish] = [new Map(flat(en)), new Map(flat(tr))];
  assert.deepEqual([...turkish.keys()].sort(), [...english.keys()].sort());

  const SAME = new Set(['.settings.othersSocks', '.settings.othersHttp', '.settings.proxyPort', '.settings.port', '.notes.name.app', '.notes.name.windows', '.notes.name.old', '.settings.allowPlaceholder']);
  for (const [name, text] of english) {
    const other = turkish.get(name);
    assert.equal(typeof other, typeof text, name);
    if (typeof text !== 'function') { if (!SAME.has(name)) assert.notEqual(other, text, name); continue; }
    assert.equal(other.length, text.length, name);
    for (const args of [[1, 1, 1], [2, 0, 0], ['a', 'b', 'c']]) {
      for (const run of [text, other]) assert.doesNotMatch([run(...args)].flat().join(''), /undefined|null|NaN|\[object/, name);
    }
  }
});
