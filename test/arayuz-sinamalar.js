'use strict';

/** Arayüzün her düğmesi: tıklanınca doğru iş yapılıyor ve ekranda görünüyor mu? */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const { test } = require('./arayuz');

const row = (id) => `[data-id="${id}"]`;
const has = async (ui, selector, expected) => {
  const seen = await ui.text(selector);
  assert.ok(seen?.includes(expected), `"${selector}" içinde "${expected}" yok: ${seen}`);
};
/** Açılan satıra giden yumuşak kaydırma bitmeden sıradaki tıklama boşa giderdi. */
const open = async (ui, id) => { await ui.click(`${row(id)} .cover`); await ui.wait(450); };

// ------------------------------------------------------------------- siteler

test('program İngilizce açılır; ilk site eklenince kendiliğinden çalışır', async (ui) => {
  await ui.fresh();
  await has(ui, '#state h1', 'Off');
  await has(ui, '#state p', 'Add the first site to begin.');
  await has(ui, '#view', 'Which one does not open for you?');

  await ui.type('#address', 'https://www.Ornek-Haber.com/sayfa?x=1');
  await ui.click('.add form [type=submit]');
  assert.deepEqual(ui.store.get().sites.map(({ host }) => host), ['ornek-haber.com']);
  assert.ok(ui.calls.includes('start'));
  await has(ui, '#state h1', 'The way is clear');
  await has(ui, '#state p', 'Your site is working.');
  await has(ui, '#hint', 'ornek-haber.com is working.');
  await has(ui, '#view .item', 'ornek-haber.com Working 0.3 s');
  assert.equal(await ui.run('return document.getElementById("address").value'), '');
});

test('elle kapatıldıysa yeni site programı açmaz', async (ui) => {
  await ui.fresh({ sites: [{ host: 'bir.test' }] });
  await ui.type('#address', 'iki.test');
  await ui.press('Return');
  await ui.wait(300);
  assert.equal(ui.store.get().sites.length, 2);
  assert.equal(ui.calls.includes('start'), false);
  await has(ui, '#hint', 'Turn Wayclear on to use it');
});

test('hazır paket adıyla, adresiyle ve önerilerden eklenir', async (ui) => {
  await ui.fresh({ language: 'tr' });
  await ui.click('#address');
  assert.ok(await ui.count('.suggest button') > 10);
  await ui.type('#address', 'dıscord');
  assert.equal(await ui.count('.suggest button'), 1);
  await ui.press('Down');
  await ui.press('Return');
  await ui.wait(500);
  assert.equal(ui.store.get().sites.length, 5);
  assert.equal(await ui.count('#view .item'), 1);
  await has(ui, '#view .item', 'Discord');

  await ui.type('#address', 'www.roblox.com/games');
  await ui.press('Return');
  await ui.wait(400);
  assert.deepEqual(ui.store.get().sites.slice(5).map(({ bundleId }) => bundleId), ['roblox', 'roblox']);
  assert.equal(await ui.count('#view .item'), 2);
});

test('ilk açılıştaki hazır düğme siteyi ekler, öneriler dile göre değişir', async (ui) => {
  const offered = () => ui.run('return [...document.querySelectorAll(".packs strong")].map((name) => name.textContent).join()');
  await ui.fresh();
  assert.match(await offered(), /^Instagram,X \(Twitter\),/);
  assert.doesNotMatch(await offered(), /Discord|Roblox|Wattpad/);
  await ui.fresh({ language: 'tr' });
  assert.match(await offered(), /^Discord,Roblox,Wattpad,/);
  await ui.click('.packs button', 'Wattpad');
  await ui.wait(300);
  assert.deepEqual(ui.store.get().sites.map(({ host }) => host), ['wattpad.com']);
  assert.ok(ui.calls.includes('start'));
});

test('adres olmayan yazı eklenmez, neden eklenmediği söylenir', async (ui) => {
  await ui.fresh();
  for (const [typed, expected] of [['', 'Paste the address'], ['bir şeyler', 'does not look like an address'], ['ornek', 'does not look like an address']]) {
    await ui.type('#address', typed);
    await ui.click('.add form [type=submit]');
    await has(ui, '#hint', expected);
  }
  assert.equal(ui.store.get().sites.length, 0);
  assert.equal(ui.calls.length, 0);
});

test('adres pencerenin herhangi bir yerine yapıştırılabilir', async (ui) => {
  await ui.fresh({ sites: [{ host: 'bir.test' }] });
  await ui.click('.tabs button', 'Settings');
  await ui.run('const data=new DataTransfer(); data.setData("text/plain"," https://iki.test/a "); document.body.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true}))');
  await ui.wait(200);
  assert.equal(await ui.run('return document.getElementById("address").value'), 'https://iki.test/a');
  assert.equal(await ui.run('return document.activeElement.id'), 'address');
  await ui.press('Return');
  await ui.wait(300);
  assert.equal(ui.store.get().sites[1].host, 'iki.test');
});

test('listede olan site yazılınca bulunur ve satırı açılır', async (ui) => {
  const [first] = await ui.fresh({ on: true, sites: [{ host: 'video.example' }, { host: 'baska.test' }] });
  await ui.type('#address', 'video');
  assert.equal(await ui.text('.suggest button'), 'video.example On your list');
  await ui.click('.suggest button');
  assert.equal(await ui.count(`${row(first.id)}.open`), 1);
  await ui.type('#address', 'video.example');
  await ui.press('Return');
  await has(ui, '#hint', 'video.example is already on your list.');
  assert.equal(ui.store.get().sites.length, 2);
});

test('çıkarılan site ve paket bütün ayarlarıyla geri alınır', async (ui) => {
  const { sitesForService } = ui.load('rules/services');
  await ui.fresh({ on: true, trusted: true, sites: [{ host: 'bir.test', note: 'not', adblock: { enabled: true, blockPatterns: ['x.test'] } }, ...sitesForService('roblox')] });
  const before = ui.store.get().sites.map(({ id, createdAt, ...rest }) => rest);
  for (const id of [ui.store.get().sites[0].id, 'pack:roblox']) {
    await open(ui, id);
    await ui.click(`${row(id)} .act`, 'Remove from list');
    await has(ui, '.notice', 'was removed from your list.');
    await ui.click('.notice .btn', 'Undo');
    await ui.wait(200);
  }
  assert.deepEqual(ui.store.get().sites.map(({ id, createdAt, ...rest }) => rest), before);
  assert.equal(await ui.count('.notice'), 0);
});

test('taşınan site yeni adresiyle sürdürülür', async (ui) => {
  await ui.fresh({ sites: [] });
  ui.answers['eski12.test'] = ['moved', { finalHost: 'eski14.test', movedTo: 'eski14.test', similar: true }];
  ui.store.addSite(ui.site('eski12.test'));
  ui.controller.active = true; ui.controller._emitState();
  await ui.wait(400);
  await has(ui, '.care', 'Moved. It is now at eski14.test.');
  await has(ui, '#state p', '1 site needs a look.');
  delete ui.answers['eski12.test'];
  await ui.click('.care .btn', 'Use new address');
  await ui.wait(300);
  assert.deepEqual(ui.store.get().sites[0].aliases, ['eski14.test']);
  assert.equal(await ui.count('.care'), 0);
  await open(ui, ui.store.get().sites[0].id);
  await ui.click('.act', 'Open in browser');
  assert.ok(ui.calls.includes('open:https://eski14.test/'));
});

test('kesilen bağlantının nedeni aranır ve yazılır', async (ui) => {
  await ui.fresh();
  ui.answers['kesik.test'] = ['cut', { ms: null, status: null, code: 'ECONNRESET' }];
  ui.fakes.diagnose = { title: 'Sağlayıcı kesiyor', detail: 'Adı görünce kesiliyor.' };
  const { id } = ui.store.addSite(ui.site('kesik.test'));
  ui.controller.active = true; ui.controller._emitState();
  await ui.wait(400);
  await has(ui, '.care .item', 'The connection is cut on the way.');
  await ui.click('.care .btn', 'Find out why');
  await ui.wait(300);
  assert.ok(ui.calls.includes('diagnose:kesik.test'));
  await has(ui, `${row(id)} .told`, 'Sağlayıcı kesiyor Adı görünce kesiliyor.');
  delete ui.answers['kesik.test'];
  await ui.click('.care .row .btn', 'Try again');
  await ui.wait(300);
  assert.equal(await ui.count('.care'), 0);
});

test('satırdaki iki anahtar çalışır; reklam için sertifika bir kez istenir', async (ui) => {
  const [site] = await ui.fresh({ on: true, sites: [{ host: 'bir.test' }] });
  const now = () => ui.store.findSite(site.id);
  await open(ui, site.id);
  await ui.click('.opt', 'Get past the block');
  assert.equal(now().access.mode, 'off');
  await ui.click('.opt', 'Get past the block');
  assert.equal(now().access.mode, 'doh');

  await ui.click('.opt', 'Remove ads');
  assert.equal(now().adblock.enabled, true);
  await has(ui, '.care', 'Ads cannot be removed yet.');
  await ui.click('.ask .btn', 'Not now');
  assert.equal(now().adblock.enabled, false);
  await ui.click('.opt', 'Remove ads');
  await ui.click('.ask .btn', 'Install certificate');
  assert.ok(ui.calls.includes('certificate'));
  await has(ui, '.notice', 'The certificate is installed.');
  assert.equal(await ui.count('.ask'), 0);
  assert.equal(await ui.count('.care'), 0);
});

test('bilgisayarda ayrı programı olan hazır sitede bütün programları kapsamak önerilir', async (ui) => {
  const { sitesForService } = ui.load('rules/services');
  await ui.fresh({ on: true, trusted: true, sites: [...sitesForService('discord'), ...sitesForService('wikipedia')] });
  await open(ui, 'pack:wikipedia');
  assert.equal(await ui.count('.ask'), 0);
  await open(ui, 'pack:discord');
  await has(ui, '.ask', 'If the Discord program on your PC does not open, cover all programs.');
  await ui.click('.ask .btn', 'Cover all programs');
  await ui.wait(200);
  assert.ok(ui.calls.includes('all:true'));
  assert.equal(await ui.count('.ask'), 0, 'açıldıktan sonra öneri kalkar');
});

test('gelişmiş ayarlar kaydedilir', async (ui) => {
  const [site] = await ui.fresh({ on: true, trusted: true, sites: [{ host: 'bir.test', adblock: { enabled: true } }] });
  const now = () => ui.store.findSite(site.id);
  const key = (name) => ui.run(`return Wayclear.idFor(${JSON.stringify(`${site.id}:${name}`)})`);
  const choose = async (name, value) => { const id = await key(name); await ui.run(`const el=document.getElementById(${JSON.stringify(id)}); el.value=${JSON.stringify(value)}; el.dispatchEvent(new Event('change',{bubbles:true}))`); await ui.wait(150); };
  await open(ui, site.id);
  await ui.click('.act.last');
  await ui.wait(400);

  await choose('method', 'header');
  assert.equal(now().access.dpiStrategy, 'header');
  await choose('mode', 'hosts');
  await ui.type(`#${await key('ip')}`, '300 yanlış');
  await ui.click('.join .btn', 'Save');
  await has(ui, '.notice', 'Enter an IP address');
  assert.equal(now().access.pinnedIp, '');
  await ui.type(`#${await key('ip')}`, '203.0.113.9');
  await ui.click('.join .btn', 'Save');
  assert.equal(now().access.pinnedIp, '203.0.113.9');

  await ui.type(`#${await key('alias')}`, 'https://bir2.test/');
  await ui.press('Return');
  assert.deepEqual(now().aliases, ['bir2.test']);
  await ui.click('.tokens button');
  assert.deepEqual(now().aliases, []);
  await ui.click('.opt', 'Include subdomains');
  assert.equal(now().includeSubdomains, false);
  await ui.click('.opt', 'Pop-up windows');
  assert.equal(now().adblock.blockPopups, false);

  await ui.type(`#${await key('blockPatterns')}`, 'reklam.test\n\n*/banner/*\nreklam.test');
  await ui.click('.stack .btn', 'Save');
  assert.deepEqual(now().adblock.blockPatterns, ['reklam.test', '*/banner/*']);
  await ui.type(`#${await key('note')}`, 'Pazar günleri');
  await ui.click('.stack .btn', 'Save');
  assert.equal(now().note, 'Pazar günleri');
  await has(ui, `${row(site.id)} .inner > .note`, 'Pazar günleri');
  assert.equal(await ui.count('.stack .btn'), 0);
});

test('sitenin bağlandığı adresler görünür, tek tıkla engellenir ve geri açılır', async (ui) => {
  const [site] = await ui.fresh({ on: true, trusted: true, sites: [{ host: 'bir.test', adblock: { enabled: true } }] });
  const log = ui.load('proxy/eventlog');
  log.record({ site, host: 'olcum.test', action: 'tunnel' });
  await open(ui, site.id);
  await ui.click('.act.last');
  await ui.wait(400);
  await has(ui, '.advanced .table', 'olcum.test 1 time');
  await ui.click('.advanced .table .btn', 'Block');
  await ui.wait(200);
  assert.deepEqual(ui.store.findSite(site.id).adblock.blockPatterns, ['olcum.test']);
  await ui.click('.advanced .table .btn', 'Allow again');
  await ui.wait(200);
  assert.deepEqual(ui.store.findSite(site.id).adblock.blockPatterns, []);
});

// ----------------------------------------------------------------- aç, kapat

test('kapı ve düğme açar, kapatır; açılmazsa nedeni yazılır', async (ui) => {
  await ui.fresh({ sites: [{ host: 'bir.test' }] });
  await ui.click('#gate button');
  await has(ui, '#state h1', 'The way is clear');
  assert.equal(await ui.run('return document.documentElement.dataset.power'), 'on');
  await ui.click('.power', 'Turn off');
  await has(ui, '#state h1', 'Off');
  ui.fakes.start = 'Kapı dolu.';
  await ui.click('.power', 'Turn on');
  await ui.wait(200);
  await has(ui, '#state h1', 'It did not turn on');
  await has(ui, '#state p', 'Kapı dolu.');
  assert.equal(await ui.run('return document.documentElement.dataset.power'), 'off');
  assert.deepEqual(ui.calls.filter((call) => /^st/.test(call)), ['start', 'stop', 'start']);
});

test('duraklatınca ne zaman açılacağı yazılır; kapalı bırakılabilir, beklemeden açılabilir', async (ui) => {
  await ui.fresh({ sites: [{ host: 'bir.test' }], on: true });
  await ui.click('.powers button', 'Pause 5 min');
  await has(ui, '#state h1', 'Paused');
  assert.match(await ui.text('#state p'), /^Turns on again at \d\d:\d\d\.$/);
  await ui.shot('duraklatildi');
  await ui.click('.powers button', 'Stay off');
  await has(ui, '#state h1', 'Off');
  assert.equal(await ui.count('.powers button'), 1);
  await ui.click('.power', 'Turn on');
  ui.store.patch({ network: { manageAdapterDns: true } }, 'settings');
  await ui.click('.powers button', 'Pause 5 min');
  await has(ui, '#state p', 'Windows will ask for permission.');
  await ui.click('.power', 'Turn on');
  await has(ui, '#state h1', 'The way is clear');
  assert.deepEqual(ui.calls.filter((call) => /^(st|pa)/.test(call)), ['pause', 'stop', 'start', 'pause', 'start']);
});

test('programla ilgili uyarıların düğmeleri işini yapar', async (ui) => {
  await ui.fresh({ on: true });
  Object.assign(ui.controller, { leftovers: { dns: true }, old: { running: true }, displaced: true, uncovered: '', warnings: ['Bir uyarı.'] });
  ui.controller._emitState();
  await ui.wait(200);
  assert.equal(await ui.count('.care .item'), 5);
  await ui.click('.care .btn', 'Put them back');
  await ui.click('.care .btn', 'Take it back');
  await ui.click('.care .btn', 'Cover again');
  await ui.click('.care .btn', 'Check again');
  await ui.click('.care .btn', 'Remove it');
  await ui.click('.care .btn', 'Understood');
  assert.deepEqual(ui.calls, ['leftovers', 'reclaim', 'all:true', 'old-check', 'old-certificate']);
  assert.equal(await ui.count('.care'), 0);
});

// ------------------------------------------------------------------- ayarlar

test('dil ve görünüm hemen değişir', async (ui) => {
  await ui.fresh({ sites: [{ host: 'bir.test' }] });
  await ui.click('.tabs button', 'Settings');
  await ui.click('.pick button', 'Türkçe');
  await ui.wait(200);
  assert.equal(ui.store.get().ui.language, 'tr');
  assert.equal(await ui.run('return document.documentElement.lang'), 'tr');
  await has(ui, '#tabs', 'Siteler Etkinlik Ayarlar');
  await open(ui, 'lists');
  await has(ui, '.lists', 'Reklamlar ve sayfaya gömülü reklam betikleri için ana liste.');
  await ui.click('.pick button', 'Koyu');
  assert.equal(ui.store.get().ui.theme, 'dark');
  await ui.click('.item .bare', 'Pencere kapanınca');
  assert.equal(ui.store.get().ui.closeToTray, false);
  await ui.click('.pick button', 'English');
  await ui.wait(200);
  await has(ui, '#tabs', 'Sites Activity Settings');
});

test('sertifika kurulur, yenilenir, kaldırılır', async (ui) => {
  await ui.fresh();
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'certificate');
  await ui.wait(200);
  await ui.click(`${row('certificate')} .btn`, 'Install');
  await has(ui, `${row('certificate')} .why`, 'Installed, valid until');
  await ui.click(`${row('certificate')} .btn`, 'Show the file');
  const before = ui.ca.info().fingerprint;
  await ui.click(`${row('certificate')} .btn`, 'Create a new one');
  await ui.wait(400);
  assert.notEqual(ui.ca.info().fingerprint, before);
  await ui.click(`${row('certificate')} .btn`, 'Install');
  await ui.click(`${row('certificate')} .btn`, 'Remove');
  await has(ui, `${row('certificate')} .why`, 'Not installed.');
  assert.deepEqual(ui.calls, ['certificate', 'folder', 'certificate-remove', 'certificate', 'certificate-remove']);
});

test('reklam listeleri kapatılır, kullanıcının listesi eklenip silinir', async (ui) => {
  await ui.fresh();
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'lists');
  await ui.click('.lists .bare', 'EasyPrivacy');
  await ui.wait(300);
  assert.equal(ui.store.get().filterLists.find(({ id }) => id === 'easyprivacy').enabled, false);
  await ui.type(`#${await ui.run('return Wayclear.idFor("list:url")')}`, 'http://liste.test/a.txt');
  await ui.click(`${row('lists')} form .btn`);
  await has(ui, '.notice', 'must start with https://');
  await ui.type(`#${await ui.run('return Wayclear.idFor("list:url")')}`, 'https://liste.test/a.txt');
  await ui.click(`${row('lists')} form .btn`);
  await ui.wait(300);
  await has(ui, '.lists li:last-child', 'liste.test');
  await ui.click('.lists .btn', 'Remove from list');
  await ui.wait(300);
  assert.equal(ui.store.get().filterLists.some(({ custom }) => custom), false);
  await ui.click(`${row('lists')} .btn`, 'Update now');
  await ui.click(`${row('lists')} .opt`, 'Use the lists');
  assert.equal(ui.store.get().useFilterLists, false);
  await has(ui, `${row('lists')} .why`, 'Switched off.');
});

test('dokunulmayan adresler eklenip çıkarılır', async (ui) => {
  await ui.fresh();
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'allowlist');
  const before = ui.store.get().allowlist.length;
  await ui.type(`#${await ui.run('return Wayclear.idFor("allow")')}`, '*.bankam.com.tr');
  await ui.press('Return');
  assert.equal(ui.store.get().allowlist.at(-1), '*.bankam.com.tr');
  await ui.type(`#${await ui.run('return Wayclear.idFor("allow")')}`, 'olmaz');
  await ui.press('Return');
  await has(ui, '.notice', 'does not look like an address');
  await ui.click('.tokens li:last-child button');
  assert.equal(ui.store.get().allowlist.length, before);
});

test('adres çözümleyici seçilir, ölçülür, kendi sunucusu yazılır', async (ui) => {
  await ui.fresh();
  const dns = () => ui.store.get().dns;
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'dns');
  await ui.click(`${row('dns')} .radio`, 'Google');
  assert.deepEqual([dns().provider, dns().fallbackProvider], ['google', '']);
  const second = await ui.run('return Wayclear.idFor("dns:second")');
  await ui.run(`const el=document.getElementById("${second}"); el.value='custom'; el.dispatchEvent(new Event('change',{bubbles:true}))`);
  await ui.wait(200);
  assert.equal(dns().fallbackProvider, 'custom');
  await ui.type(`#${await ui.run('return Wayclear.idFor("dns:url")')}`, 'https://dns.test/dns-query');
  await ui.click(`${row('dns')} .join .btn`, 'Save');
  assert.equal(dns().customDohUrl, 'https://dns.test/dns-query');
  await ui.click(`${row('dns')} .btn`, 'Measure all');
  await ui.wait(300);
  await has(ui, `${row('dns')} .radio`, 'Cloudflare');
  assert.ok(ui.calls.includes('dns:custom'));
  await ui.click(`${row('dns')} .opt`);
  assert.equal(dns().blockAdDomains, true);
  await ui.click(`${row('dns')} .btn`, 'Forget');
  await has(ui, '.notice', 'Forgotten.');
});

test('engel aşma, bütün programlar ve kapı numaraları ayarlanır', async (ui) => {
  await ui.fresh();
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'split');
  await ui.click(`${row('split')} .radio`, 'Only on your sites');
  assert.equal(ui.store.get().proxy.tlsFragment, 'listed');
  await ui.click(`${row('split')} .opt`, 'Remember what works');
  assert.equal(ui.store.get().proxy.dpiLearn, false);

  await open(ui, 'all');
  await ui.click(`${row('all')} .opt`);
  assert.ok(ui.calls.includes('all:true'));
  await has(ui, `${row('all')} .why`, 'programs that ignore the Windows proxy setting');

  await open(ui, 'others');
  await ui.click(`${row('others')} .table .btn`, 'Copy');
  assert.ok(ui.calls.includes('copy:127.0.0.1:18180'));
  await ui.type(`#${await ui.run('return Wayclear.idFor("port:socks")')}`, '1090');
  await ui.click(`${row('others')} .field:nth-child(2) .btn`, 'Save');
  assert.equal(ui.store.get().socks.listenPort, 1090);
  assert.ok(ui.calls.includes('restart'));
  await ui.click(`${row('others')} .opt`, 'SOCKS5');
  assert.equal(ui.store.get().socks.enabled, false);
  await ui.click(row('watch') + ' .bare');
  assert.equal(ui.store.get().checkSites, false);
});

test('vekil eklenir, sınanır, siteye verilir, silinir', async (ui) => {
  const [site] = await ui.fresh({ sites: [{ host: 'bir.test' }] });
  const id = (name) => ui.run(`return Wayclear.idFor("proxy:${name}")`);
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'proxies');
  await ui.type(`#${await id('host')}`, '203.0.113.10');
  await ui.type(`#${await id('port')}`, '1085');
  await ui.type(`#${await id('name')}`, 'Uzak');
  await ui.type(`#${await id('password')}`, 'gizli');
  await ui.click(`${row('proxies')} .btn`, 'Test');
  await has(ui, `${row('proxies')} form .acts`, 'Works, 90 ms');
  await ui.click(`${row('proxies')} .btn`, 'Add proxy');
  await ui.wait(150);
  const [proxy] = ui.store.get().upstreams;
  assert.deepEqual([proxy.name, proxy.host, proxy.port, proxy.type], ['Uzak', '203.0.113.10', 1085, 'socks5']);
  assert.notEqual(proxy.password, 'gizli');
  assert.equal(await ui.run(`return document.getElementById("${await id('password')}").value`), '');
  await has(ui, `${row('proxies')} .table`, 'Uzak SOCKS5, 203.0.113.10:1085');

  await ui.click('.tabs button', 'Sites');
  await open(ui, site.id);
  await ui.click('.act.last');
  await ui.wait(400);
  for (const [name, value] of [['mode', 'upstream'], ['proxy', proxy.id]]) {
    await ui.run(`const el=document.getElementById(Wayclear.idFor("${site.id}:${name}")); el.value="${value}"; el.dispatchEvent(new Event('change',{bubbles:true}))`);
    await ui.wait(150);
  }
  assert.deepEqual([ui.store.findSite(site.id).access.mode, ui.store.findSite(site.id).access.upstreamId], ['upstream', proxy.id]);
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'proxies');
  await ui.click(`${row('proxies')} .table .btn`, 'Remove');
  assert.equal(ui.store.get().upstreams.length, 0);
  assert.equal(ui.store.findSite(site.id).access.mode, 'doh');
});

test('zaman kuralı eklenir, kapatılır, silinir', async (ui) => {
  await ui.fresh();
  await ui.click('.tabs button', 'Settings');
  await open(ui, 'times');
  await ui.click(`${row('times')} .btn`, 'Add rule');
  await has(ui, '.notice', 'Add at least one address.');
  await ui.type(`#${await ui.run('return Wayclear.idFor("time:hosts")')}`, 'oyun.test, https://www.video.test/x');
  await ui.click('.days button', 'Sat');
  await ui.click(`${row('times')} .btn`, 'Add rule');
  await ui.wait(150);
  const [rule] = ui.store.get().schedules;
  assert.deepEqual([rule.hosts, rule.days, rule.from, rule.to, rule.mode, rule.enabled], [['oyun.test', 'video.test'], [1, 2, 3, 4, 5, 6], '09:00', '17:00', 'block', true]);
  await has(ui, `${row('times')} .table`, 'oyun.test, video.test. Mon Tue Wed Thu Fri Sat, 09:00–17:00. Closed');
  await ui.click(`${row('times')} .table .bare`);
  assert.equal(ui.store.get().schedules[0].enabled, false);
  await ui.click(`${row('times')} .table .btn`, 'Remove');
  assert.equal(ui.store.get().schedules.length, 0);
});

test('site listesi dosyaya yazılıp geri alınır; baştan başlamak her şeyi siler, dili korur', async (ui) => {
  await ui.fresh({ language: 'tr', on: true, sites: [{ host: 'bir.test', note: 'n' }, { host: 'iki.test' }] });
  await ui.click('.tabs button', 'Ayarlar');
  await ui.click(`${row('backup')} .btn`, 'Dışa aktar');   // vazgeçilirse bir şey olmaz
  assert.equal(await ui.count('.notice'), 0);
  ui.fakes.file = path.join(ui.dataDir, 'liste.json');
  await ui.click(`${row('backup')} .btn`, 'Dışa aktar');
  assert.equal(JSON.parse(fs.readFileSync(ui.fakes.file, 'utf8')).sites.length, 2);

  await open(ui, 'reset');
  await ui.click(`${row('reset')} .btn.danger`);
  await ui.wait(300);
  assert.ok(ui.calls.includes('stop'));
  assert.deepEqual([ui.store.get().sites.length, ui.store.get().ui.language], [0, 'tr']);

  await ui.click(`${row('backup')} .btn`, 'İçe aktar');
  await ui.wait(200);
  assert.deepEqual(ui.store.get().sites.map(({ host, note }) => [host, note]), [['bir.test', 'n'], ['iki.test', '']]);
  await has(ui, '.notice', '2 site eklendi');
});

// ------------------------------------------------------------------- etkinlik

test('etkinlik özeti, süzgeç, temizleme ve günlük', async (ui) => {
  const [site] = await ui.fresh({ on: true, sites: [{ host: 'bir.test' }] });
  await ui.click('.tabs button', 'Activity');
  await has(ui, '#view', 'Nothing to show yet.');
  ui.history.bumpSite(site.id, { requests: 12, requestsBlocked: 3 });
  ui.history.bump({ proxyBlocked: 3, proxyRequests: 12 });
  ui.traffic();
  await ui.wait(400);
  assert.equal(await ui.count('.events li'), 6);
  await has(ui, '.events li', 'radio.example Did not connect, no answer');
  await ui.click('.pick button', 'Removed');
  assert.equal(await ui.count('.events li'), 2);
  await ui.click('.pick button', 'Problems');
  assert.equal(await ui.count('.events li'), 1);
  await ui.wait(2600);
  await has(ui, '.lead', 'removed 3 ads');
  await has(ui, 'table', 'bir.test 12 3');
  await ui.click('.btn', 'Clear history');
  await ui.wait(200);
  assert.equal(await ui.count('.events li'), 0);
  await has(ui, '#view', 'Nothing to show yet.');
  await open(ui, 'log');
  await ui.wait(300);
  await has(ui, 'pre.log', 'INFO');
  await ui.click(`${row('log')} .btn`, 'Clear');
  await ui.wait(200);
  assert.equal((await ui.text('pre.log')).length < 200, true);
});

// ------------------------------------------------------------- klavye, yerleşim

test('her şey klavyeyle yapılabilir', async (ui) => {
  const [site] = await ui.fresh({ on: true, sites: [{ host: 'bir.test' }] });
  await ui.press('3', ['control']);
  assert.equal(await ui.run('return Wayclear.state.tab'), 'settings');
  await ui.press('1', ['control']);
  await ui.run('document.getElementById("address").focus()');
  await ui.press('Tab');
  assert.equal(await ui.run('return document.activeElement.innerText'), 'Add');
  await ui.press('Tab');
  assert.equal(await ui.run('return document.activeElement.className'), 'cover');
  await ui.press('Return');
  await ui.wait(300);
  assert.equal(await ui.count(`${row(site.id)}.open`), 1);
  await ui.press('Tab');
  await ui.press('Space');
  await ui.wait(150);
  assert.equal(ui.store.findSite(site.id).access.mode, 'off');
  await ui.press('Escape');
  await ui.wait(400);
  assert.equal(await ui.count('.item.open'), 0);

  await ui.press('3', ['control']);
  await ui.run('document.querySelector(".pick [aria-checked=true]").focus()');
  await ui.press('Right');
  await ui.wait(200);
  assert.equal(ui.store.get().ui.language, 'tr');
});

/** Taşan yazı, üst üste binen düğme, adsız denetim ve yinelenen kimlik arar. */
const INSPECT = `
  const bad=[]; const seen=new Set();
  const page=document.documentElement; if(page.scrollWidth>page.clientWidth) bad.push('sayfa yana taşıyor');
  const scroll=document.getElementById('scroll'); if(scroll.scrollWidth>scroll.clientWidth+1) bad.push('içerik yana taşıyor');
  for(const el of document.querySelectorAll('[id]')){ if(seen.has(el.id)) bad.push('yinelenen kimlik '+el.id); seen.add(el.id); }
  for(const el of document.querySelectorAll('button,input,select,textarea,a')){
    if(!el.checkVisibility({visibilityProperty:true})) continue;
    const name=(el.getAttribute('aria-label')||(el.getAttribute('aria-labelledby')||'').split(' ').map((id)=>document.getElementById(id)?.innerText||'').join(' ')||el.labels?.[0]?.innerText||el.innerText||'').trim();
    if(!name) bad.push('adsız '+el.tagName+'.'+el.className);
  }
  if(/undefined|\\[object|NaN/.test(document.body.innerText)) bad.push('eksik metin');
  const box=(el)=>el.getBoundingClientRect();
  for(const el of document.querySelectorAll('.btn,.opt,.act,.pick button,.name,.why,h1,h2,h3,label')){
    const b=box(el); if(!b.width||!b.height) continue;
    if(b.right>innerWidth+0.5||b.left<-0.5) bad.push('dışarı taşan '+(el.innerText||'').slice(0,40));
    if(!el.matches('.item[data-id] .row *')||!/-/.test(el.innerText)){ el.style.overflowWrap='normal'; const cut=el.scrollWidth>el.clientWidth+1&&!getComputedStyle(el).textOverflow.includes('ellipsis'); el.style.overflowWrap=''; if(cut) bad.push('kelimesi bölünen '+(el.innerText||'').slice(0,40)); }
    if(!getComputedStyle(el).textOverflow.includes('ellipsis')&&el.scrollWidth>el.clientWidth+1&&getComputedStyle(el).display!=='inline') bad.push('sığmayan '+(el.innerText||'').slice(0,40));
  }
  const axis=parseFloat(getComputedStyle(document.querySelector('.add')).right);
  for(const el of document.querySelectorAll('.add form > *')) if(el.checkVisibility()&&box(el).right>innerWidth-axis+1) bad.push('kenara taşan '+el.className);
  for(const row of document.querySelectorAll('.row')){
    const parts=[...row.children].filter((el)=>!el.matches('.cover')&&box(el).width).sort((a,b)=>box(a).left-box(b).left);
    for(let i=1;i<parts.length;i+=1){ const a=box(parts[i-1]), b=box(parts[i]); if(a.right>b.left+1&&a.bottom>b.top+1&&b.bottom>a.top+1) bad.push('üst üste '+parts[i-1].innerText.slice(0,30)+' / '+parts[i].innerText.slice(0,30)); }
  }
  return [...new Set(bad)];`;

for (const language of ['en', 'tr']) {
  test(`dar pencerede uzun adlarla da her şey yerine sığar (${language})`, async (ui) => {
    const long = 'cok-uzun-bir-alan-adi-sigar-mi-diye-bakilan-ornek-site.com.tr';
    const [first] = await ui.fresh({
      language, on: true, trusted: true,
      sites: [{ host: long, note: 'Uzunca bir not. '.repeat(12), adblock: { enabled: true, blockPatterns: ['a.test'] } }, { host: 'bir.test' }, ...ui.load('rules/services').sitesForService('discord')],
    });
    ui.answers['bir.test'] = ['bad-certificate', {}];
    await ui.health.check(ui.store.get().sites[1].id);
    ui.controller.displaced = true;
    ui.controller._emitState();
    const [width, height] = ui.win.getSize();
    ui.win.setSize(860, 600);
    await ui.wait(400);
    const problems = [];
    const look = async (where) => problems.push(...(await ui.run(INSPECT)).map((text) => `${where}: ${text}`));
    try {
      await look('siteler');
      await ui.shot(`dar-siteler-${language}`);
      await open(ui, first.id);
      await ui.click('.act.last');
      await ui.wait(500);
      await look('gelişmiş');
      await ui.shot(`dar-gelismis-${language}`);
      await ui.press('2', ['control']);
      ui.traffic();
      await ui.wait(400);
      await look('etkinlik');
      await ui.shot(`dar-etkinlik-${language}`);
      await ui.press('3', ['control']);
      for (const id of ['certificate', 'lists', 'allowlist', 'dns', 'split', 'all', 'proxies', 'others', 'times', 'reset', 'about']) {
        await open(ui, id);
        await ui.wait(150);
        await look(id);
        await ui.shot(`dar-${id}-${language}`);
      }
      ui.store.patch({ network: { manageAdapterDns: true } }, 'settings');
      Object.assign(ui.controller, { active: false, pausedUntil: Date.now() });
      ui.controller._emitState();
      await ui.press('1', ['control']);
      await ui.wait(500);
      assert.equal(await ui.count('.powers button'), 2);
      await look('duraklatılmış');
      await ui.shot(`dar-duraklatilmis-${language}`);
    } finally { ui.win.setSize(width, height); await ui.wait(200); }
    assert.deepEqual(problems, []);
  });
}

// ------------------------------------------------------------------ görüntüler

if (process.env.GORUNTU) test('görüntüler', async ({ shot, click, fill, traffic, wait, fresh, controller, ca }) => {
  await fresh({ language: process.env.DIL, keepDays: true });
  await shot('ilk');
  ca.trusted = true; ca.emit('trust', true);
  controller.active = true; controller._emitState();
  const rows = fill();
  traffic();
  await wait(3200);
  await shot('acik');
  await click(`[data-id="${rows.film.id}"] .cover`);
  await shot('satir');
  await click('.act.last');
  await wait(500);
  await shot('gelismis');
  await click(`[data-id="${rows.film.id}"] .cover`);
  await click('.tabs button:nth-child(2)');
  await shot('etkinlik');
  await click('.tabs button:nth-child(3)');
  await shot('ayarlar');
  await click('[data-id="dns"] .cover');
  await wait(400);
  await shot('ayar-dns');
  await click('[data-id="proxies"] .cover');
  await wait(400);
  await shot('ayar-vekil');
  await click('[data-id="times"] .cover');
  await wait(400);
  await shot('ayar-zaman');
  await click('.tabs button:nth-child(1)');
  controller.active = false; controller._emitState();
  await wait(700);
  await shot('kapali');
});
