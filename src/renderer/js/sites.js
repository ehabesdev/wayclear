'use strict';

/** Siteler: bakılması gerekenler üstte, sorunsuz olanlar altta, ayrıntı satırın içinde. */
(function (W) {
  const { h, state, button, head, toggle, item, field, select, input, draft, forget, icon } = W;

  function view() {
    const entries = W.items();
    const warnings = notes();
    const bad = entries.filter((entry) => entry.problem);
    const fine = entries.filter((entry) => !entry.problem);
    return [
      (warnings.length > 0 || bad.length > 0) && h('section.care', { key: 'care' }, head(W.t.sites.care),
        h('ul', null, warnings, bad.map(careRow))),
      fine.length > 0 && h('section', { key: 'fine' },
        head(!bad.length ? W.t.sites.yours : W.isOn() ? W.t.sites.fine : W.t.sites.others, fine.some((entry) => entry.result?.ms) && W.isOn() && W.t.sites.time),
        h('ul', null, fine.map(siteRow))),
      entries.length === 0 && firstRun(),
    ];
  }

  // ------------------------------------------------------------------- satırlar

  function siteRow(entry) {
    const { result, checking, paused } = entry;
    const on = W.isOn();
    return item({
      id: entry.id,
      mark: checking ? 'wait' : !on || paused || !result?.state ? 'idle' : 'open',
      name: entry.name,
      why: doing(entry, on),
      end: on && !checking && !paused && result?.ms ? h('time', null, W.seconds(result.ms)) : null,
      detail: () => detail(entry),
      told: state.told === entry.id,
    });
  }

  function doing({ result, checking, paused, passes, cleans, ads, service, sites }, on) {
    const { sites: words, add } = W.t;
    if (checking) return words.trying;
    if (paused) return words.paused;
    const parts = [];
    if (on) {
      if (!result?.state) parts.push(words.untried);
      else if (result.state === 'robot-check') parts.push(words.robot);
      else if (!passes) parts.push(cleans ? words.onlyAds : words.asIs);
      else parts.push(words.working);
      if (cleans && ads) parts.push(words.adsToday(ads, W.number(ads)));
    }
    if (service && sites.length > 1) parts.push(add.addresses(sites.length));
    return parts.join(', ');
  }

  const RETRY = { cut: 'why', unreachable: 'why' };

  function careRow(entry) {
    const { sites: words } = W.t;
    const { result, problem, checking } = entry;
    const to = h('b', null, result.movedTo || result.finalHost);
    const why = problem === 'moved' ? (result.similar ? words.moved(to) : words.elsewhere(to)) : words[result.code === 'parked' ? 'parked' : problem];

    let action;
    if (problem === 'moved') action = button(words.useNew, () => W.follow(entry), { busy: checking });
    else if (RETRY[problem] && !state.reasons?.[entry.id]) action = button(state.busy.has(`why:${entry.id}`) ? words.findingOut : words.findOut, () => W.diagnose(entry), { busy: checking || state.busy.has(`why:${entry.id}`) });
    else action = button(checking ? words.trying : words.tryAgain, () => W.check(entry), { busy: checking });
    return item({ id: entry.id, mark: 'blocked', name: entry.name, why, action, detail: () => detail(entry), kind: 'needs', told: state.told === entry.id });
  }

  /** Programın kendisiyle ilgili uyarılar da aynı biçimdedir. */
  function notes() {
    const { notes: words } = W.t;
    const { status, busy } = state;
    const address = `${status.proxy.host || '127.0.0.1'}:${status.proxy.port || state.config.proxy.listenPort}`;
    const DO = {
      leftovers: () => W.bridge.protection.cleanLeftovers(),
      'proxy-taken': () => W.bridge.protection.reclaim(),
      uncovered: () => W.bridge.protection.allPrograms(true),
      certificate: () => W.installCertificate(),
      'manual-proxy': () => W.bridge.settings.patch({ proxy: { autoConfigureSystem: true } }),
      'lists-off': () => W.bridge.settings.patch({ useFilterLists: true }),
      'old-running': () => W.bridge.app.checkOld(),
      'old-certificate': () => W.bridge.app.removeOldCertificate(),
    };
    return status.notes.map((note, index) => {
      const key = `note:${note.id}:${note.host || note.detail || ''}`;
      if (state.hidden.has(key)) return null;
      const name = note.host || (note.id.startsWith('old-') ? words.name.old : note.id === 'leftovers' || note.id === 'proxy-taken' ? words.name.windows : words.name.app);
      const text = words[note.id];
      const act = DO[note.id];
      const done = note.id === 'certificate-finding'
        ? () => W.run(key, () => W.bridge.alerts.acknowledge(note.host, note.kind))
        : () => { state.hidden.add(key); W.refresh(); };
      return item({
        id: `${key}:${index}`, kind: 'needs', mark: 'blocked', name,
        why: note.detail || (typeof text === 'function' ? text(address) : text),
        action: act ? button(words[`${note.id}Do`], () => W.run(key, act), { busy: busy.has(key) || busy.has('certificate') }) : button(words.understood, done),
      });
    }).filter(Boolean);
  }

  // ------------------------------------------------------------------- ayrıntı

  function detail(entry) {
    const { sites: words, certificate, settings } = W.t;
    const { cleans, passes, ads, paused, result, service } = entry;
    const trusted = state.status.ca.trusted;
    const reason = state.reasons?.[entry.id];
    if (paused) return h('div.acts', null, act('retry', words.resume, () => W.change(entry, { enabled: true })), act('remove', words.remove, () => W.remove(entry)));

    return [
      entry.main.note && h('p.note', null, entry.main.note),
      (reason || entry.problem) && h('p.told', null, h('strong', null, (reason || result).title), ' ', (reason || result).detail),
      h('div.opts', null,
        toggle({ on: passes, title: words.pass, text: passes ? words.passOn : words.passOff, change: (on) => W.change(entry, { access: { mode: on ? 'doh' : 'off' } }) }),
        toggle({
          on: cleans, title: words.clean, change: (on) => W.change(entry, { adblock: { enabled: on } }),
          text: !cleans ? words.cleanOff : !trusted ? words.cleanWaits : ads ? words.cleanCount(ads, W.number(ads)) : words.cleanOn,
        })),
      cleans && !trusted && h('div.ask', null,
        h('p', null, certificate.need, ' ', certificate.where),
        h('div.acts', null,
          button(certificate.install, W.installCertificate, { kind: 'main', busy: state.busy.has('certificate') }),
          button(certificate.later, () => W.change(entry, { adblock: { enabled: false } })))),
      passes && service?.program && !state.config.network.manageAdapterDns && h('div.ask', null,
        h('p', null, words.program(service.name)),
        h('div.acts', null, button(settings.allSwitch, () => W.run('all', () => W.bridge.protection.allPrograms(true)), { busy: state.busy.has('all') }))),
      h('div.acts', null,
        act('open', words.open, () => W.bridge.app.openLink(`https://${entry.host}/`)),
        act('retry', words.tryNow, () => W.check(entry), entry.checking),
        act('remove', words.remove, () => W.remove(entry)),
        h('button.act.last', { type: 'button', 'aria-expanded': state.advanced, onclick: () => openAdvanced(entry) }, words.advanced, icon('down'))),
      h('div.more', { class: state.advanced ? 'shown' : '' }, state.advanced && h('div.advanced', null, advanced(entry))),
    ];
  }

  const act = (name, label, onclick, busy) => h('button.act', { type: 'button', 'aria-disabled': busy || undefined, onclick: busy ? null : onclick }, icon(name), label);

  function openAdvanced(entry) {
    const open = !state.advanced;
    W.set({ advanced: open, traffic: null });
    if (!open) return;
    loadTraffic(entry);
    W.reveal(entry.id, 'start');
  }
  async function loadTraffic(entry) {
    const result = await W.bridge.traffic.forSite(entry.main.id);
    if (result.ok) W.set({ traffic: { ...result, id: entry.main.id } });
  }

  const lines = (text) => [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
  const isIp = (text) => /^(\d{1,3}\.){3}\d{1,3}$/.test(text) || (/^[\da-f:.]+$/i.test(text) && text.includes(':'));

  function advanced(entry) {
    const { advanced: words } = W.t;
    const { main, service, sites, cleans } = entry;
    const { access, adblock } = main;
    const change = (changes) => W.change(entry, changes);
    const { upstreams } = state.config;
    const key = (name) => `${main.id}:${name}`;

    return [
      h('div.grid', null,
        field(key('mode'), words.connection, (id) => select({
          id, value: access.mode === 'off' ? 'doh' : access.mode, change: (mode) => change({ access: { mode } }),
          options: [{ value: 'doh', label: words.auto }, { value: 'hosts', label: words.hosts }, { value: 'upstream', label: words.upstream }],
        })),
        access.mode === 'hosts' && field(key('ip'), words.ip, (id) => h('div.join', null,
          input(key('ip'), { id, saved: access.pinnedIp, placeholder: '203.0.113.10', inputmode: 'decimal' }),
          button(words.save, () => {
            const ip = draft(key('ip'), access.pinnedIp).trim();
            if (ip && !isIp(ip)) W.tell(words.ipBad, { bad: true }); else change({ access: { pinnedIp: ip } });
          }))),
        access.mode === 'upstream' && field(key('proxy'), words.proxy, (id) => (upstreams.length
          ? select({ id, value: access.upstreamId || '', change: (upstreamId) => change({ access: { upstreamId } }), options: [{ value: '', label: words.choose }, ...upstreams.map(({ id: value, name }) => ({ value, label: name }))] })
          : h('p.note', { id }, words.noProxy))),
        access.mode !== 'upstream' && field(key('method'), words.method, (id) => select({
          id, value: access.dpiStrategy, change: (dpiStrategy) => change({ access: { dpiStrategy } }),
          options: Object.entries(words.methods).map(([value, label]) => ({ value, label })),
        }))),

      service
        ? h('section', null, h('h3', null, words.members), h('p.note', null, sites.map(({ host }) => host).join(', ')))
        : [
          toggle({ on: main.includeSubdomains, title: words.subdomains, text: words.subdomainsText(main.host), change: (includeSubdomains) => change({ includeSubdomains }) }),
          h('section', null, h('h3', null, words.aliases),
            tokens(main.aliases || [], (aliases) => change({ aliases })),
            adder(key('alias'), words.aliasPlaceholder, (host) => change({ aliases: [...(main.aliases || []), host] }))),
        ],

      cleans && h('section', null, h('h3', null, words.what),
        h('div.opts', null,
          toggle({ on: adblock.blockPopups, title: words.popups, text: words.popupsText, change: (blockPopups) => change({ adblock: { blockPopups } }) }),
          state.presets.map((preset) => toggle({
            on: adblock.presets.includes(preset.id), title: preset.name, text: preset.description,
            change: (on) => change({ adblock: { presets: on ? [...adblock.presets, preset.id] : adblock.presets.filter((id) => id !== preset.id) } }),
          })))),
      cleans && [['blockPatterns', words.patterns, words.patternsText], ['hideSelectors', words.selectors, words.selectorsText]].map(([name, label, text]) => (
        written(key(name), label, text, adblock[name].join('\n'), (now) => change({ adblock: { [name]: lines(now) } })))),
      written(key('note'), words.note, words.noteText, main.note || '', (now) => change({ note: now.trim() }), 2),

      cleans && traffic(entry),
    ];
  }

  /** Kaydet düğmesi yalnızca yazı değişince çıkar. */
  function written(key, label, text, saved, save, rows = 3) {
    const now = draft(key, saved);
    return field(key, label, (id) => h('div.stack', null,
      input(key, { id, saved, rows }),
      now !== saved && button(W.t.advanced.save, async () => { if ((await save(now)).ok) forget(key); }, { kind: 'main' })), text);
  }

  function traffic(entry) {
    const { advanced: words } = W.t;
    const seen = state.traffic?.id === entry.main.id ? state.traffic : null;
    if (!seen) return null;
    const rule = async (work) => { await W.run('rule', work); loadTraffic(entry); };
    return h('section', null, h('h3', null, words.traffic),
      h('p.note', null, seen.hosts.length ? words.trafficText : words.trafficEmpty),
      h('ul.table', null, seen.hosts.slice(0, 60).map((record) => h('li', { key: record.host },
        h('span', null, record.host),
        h('span.dim', null, words.requests(record.requests, W.number(record.requests))),
        record.byUser ? button(words.unblock, () => rule(() => W.bridge.traffic.unblock(entry.main.id, record.host)), { kind: 'quiet' })
          : record.blockedNow ? h('span.dim', null, words.blockedByList)
            : button(words.block, () => rule(() => W.bridge.traffic.block(entry.main.id, record.host)), { kind: 'quiet' })))));
  }

  /** Çıkarılabilir küçük adlar. */
  const tokens = (list, change) => list.length > 0 && h('ul.tokens', null, list.map((name) => h('li', { key: name }, name,
    h('button', { type: 'button', 'aria-label': W.t.settings.removeItem(name), onclick: () => change(list.filter((other) => other !== name)) }, icon('close')))));

  /** Adres ekleme satırı. */
  const adder = (key, placeholder, add, valid = W.toHost) => h('form.join', {
    onsubmit: (event) => {
      event.preventDefault();
      const value = valid(draft(key));
      if (!value) W.tell(W.t.add.invalid, { bad: true }); else { forget(key); add(value); }
    },
  }, input(key, { placeholder, 'aria-label': placeholder }), button(W.t.settings.add, null, { type: 'submit' }));

  // ------------------------------------------------------------------ ilk açılış

  /** Engelli hizmetler ülkeden ülkeye değişir: Türkçede Türkiye'de, İngilizcede birçok ülkede kapalı olanlar öndedir. */
  const SUGGESTED = {
    en: ['instagram', 'x-twitter', 'youtube', 'reddit', 'soundcloud', 'wikipedia', 'whatsapp', 'telegram', 'signal'],
    tr: ['discord', 'roblox', 'wattpad', 'wikipedia', 'x-twitter', 'instagram', 'reddit', 'soundcloud', 'telegram'],
  };

  function firstRun() {
    const { first, add } = W.t;
    return h('section.first', { key: 'first' }, head(first.title),
      h('p', null, first.text),
      h('div.packs', null, SUGGESTED[W.language].map((id) => state.services.find((service) => service.id === id)).filter(Boolean).map((service) => h('button', {
        type: 'button', key: service.id, onclick: () => W.run('add', async () => ({ ok: Boolean(await W.add(service.name)) || true })),
      }, h('strong', null, service.name), h('span', null, add.addresses(service.domainCount))))),
      h('div.pair', null,
        h('div', null, h('h3', null, first.language), W.languageChoice()),
        h('div', null, h('h3', null, first.how), h('p.note', null, first.howText))));
  }

  const languageChoice = () => W.choice({
    label: W.t.settings.language, value: W.language, change: (language) => W.patch({ ui: { language } }),
    options: [{ value: 'en', label: 'English', lang: 'en' }, { value: 'tr', label: 'Türkçe', lang: 'tr' }],
  });

  Object.assign(W, { sitesView: view, tokens, adder, languageChoice });
}(window.Wayclear ??= {}));
