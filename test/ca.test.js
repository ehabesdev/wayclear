'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');

const { load } = require('./ortam');

const ca = load('proxy/ca');
const paths = load('core/paths');

const leafOf = (host) => new crypto.X509Certificate(ca._issue(host));

test('siteye verilen sertifika kök sertifikayla doğrulanır ve yalnızca o ada aittir', () => {
  ca.ensure();
  const root = new crypto.X509Certificate(ca.certPem);
  const leaf = leafOf('ornek.test');
  assert.equal(leaf.checkIssued(root), true);
  assert.equal(leaf.verify(root.publicKey), true);
  assert.equal(leaf.checkHost('ornek.test'), 'ornek.test');
  assert.equal(leaf.checkHost('baska.test'), undefined);
  assert.equal(leaf.ca, false);
  assert.equal(root.ca, true);
});

test('seri numarası ne çıkarsa çıksın sertifika geçerlidir', (t) => {
  const random = crypto.randomBytes;
  for (const start of ['00', '0000', '007f', '0080', '7f', '80', 'ff']) {
    t.mock.method(crypto, 'randomBytes', (size) => (size === 16 ? Buffer.from(start.padEnd(32, '11'), 'hex') : random(size)));
    assert.ok(ca.contextFor(`s${start}.test`), start);
    assert.match(leafOf('ornek.test').serialNumber, /^[4-7][0-9A-F]{31}$/);
  }
});

test('kök sertifika yeniden açılışta aynı kalır; dosyalar silinince yenisi üretilir', () => {
  const first = ca.info().fingerprint;
  ca.cert = null;
  assert.equal(ca.ensure().fingerprint, first);
  ca.forget();
  assert.equal(fs.existsSync(paths.caKeyFile()), false);
  assert.notEqual(ca.ensure().fingerprint, first);
});
