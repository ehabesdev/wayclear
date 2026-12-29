'use strict';

/** Ayarlar: her satır kendi durumunu tek cümleyle söyler, gereken yerde içine açılır. */
(function (W) {
  const { h, state, button, head, toggle, item, field, select, input, draft, forget } = W;

  const view = () => [
    group(W.t.settings.general, language(), theme(), direct('closeToTray', W.t.settings.tray, W.t.settings.trayText), direct('startMinimized', W.t.settings.hidden, W.t.settings.hiddenText)),
    group(W.t.settings.ads, certificate(), lists(), allowlist()),
    group(W.t.settings.connection, dns(), split(), allPrograms(), proxies(), others(), times(), watch()),
    group(W.t.settings.data, backup(), reset(), about()),
  ];

  const group = (title, ...rows) => h('section', { key: title }, head(title), h('ul.settings', null, rows));

  /** Açılmayan satır: solda ad, sağda denetimin kendisi. */
  const plain = (id, name, why, control) => h('li.item', { key: id, 'data-id': id }, h('div.row', null, h('span.name', null, name), h('span.why', null, why), h('span.end', null, control)));

  const lever = (label, on, change) => h('button.bare', { type: 'button', role: 'switch', 'aria-checked': on, 'aria-label': label, onclick: () => change(!on) }, h('span.tog'));
  const direct = (name, title, text) => plain(name, title, text, lever(title, state.config.ui[name], (on) => W.patch({ ui: { [name]: on } })));

  const language = () => plain('language', W.t.settings.language, '', W.languageChoice());
  const theme = () => plain('theme', W.t.settings.theme, '', W.choice({
    label: W.t.settings.theme, value: state.config.ui.theme, change: (value) => W.patch({ ui: { theme: value } }),
    options: Object.entries(W.t.settings.themes).map(([value, label]) => ({ value, label })),
  }));

  // ----------------------------------------------------------------- reklamlar

  function certificate() {
    const { settings: words, certificate: about } = W.t;
    const { ca } = state.status;
    const busy = state.busy.has('certificate');
    const act = (work, after) => W.run('certificate', async () => { const result = await work(); if (result.ok) after?.(result); return result; });
    return item({
      id: 'certificate', name: words.cert, why: ca.trusted ? words.certOk(W.date(ca.notAfter)) : words.certNone,
      detail: () => [
        h('p', null, about.need, ' ', about.where),
        h('p.note', null, words.certBrowsers),
        ca.generated && !ca.keyProtected && h('p.warn', null, words.certPlain),
        ca.fingerprint && h('p.note', null, words.certFinger, h('br'), h('code', null, ca.fingerprint)),
        h('div.acts', null,
          ca.trusted
            ? button(words.certRemove, () => act(() => W.bridge.certificate.remove()), { busy })
            : button(words.certInstall, W.installCertificate, { kind: 'main', busy }),
          button(words.certRenew, () => act(() => W.bridge.certificate.renew(), () => W.tell(words.certRenewed)), { busy }),
          ca.generated && button(words.certShow, () => W.bridge.certificate.reveal(), { kind: 'quiet' })),
      ],
    });
  }

  function lists() {
    const { settings: words } = W.t;
    const { lists: summary, config } = state;
    const on = summary.lists.filter((list) => list.enabled);
    const failing = summary.health.failing.length + summary.health.never.length;
    const rules = on.reduce((sum, list) => sum + list.network + list.cosmetic, 0);
    const updating = summary.updating || state.busy.has('lists');
    const act = (work) => W.run('lists', async () => { const result = await work(); if (result.summary) W.set({ lists: result.summary }); return result; });
    return item({
      id: 'lists', name: words.lists,
      why: !config.useFilterLists ? words.listsOff : updating ? words.listsUpdating : failing ? words.listsFailing(failing) : words.listsOn(on.length, W.number(rules)),
      detail: () => [
        toggle({ on: config.useFilterLists, title: words.listsUse, text: words.listsUseText, change: (useFilterLists) => W.patch({ useFilterLists }) }),
        h('ul.table.lists', null, summary.lists.map((list) => h('li', { key: list.id },
          h('span', null, h('strong', null, list.name), h('span.note', null, list.description || list.url)),
          h('span.dim', null, list.error && list.enabled ? list.error : list.updatedAt ? words.listRules(W.number(list.network + list.cosmetic)) : words.listNever),
          list.custom && button(W.t.sites.remove, () => act(() => W.bridge.lists.remove(list.id)), { kind: 'quiet' }),
          lever(list.name, list.enabled, (enabled) => act(() => W.bridge.lists.toggle(list.id, enabled)))))),
        h('div.acts', null, button(updating ? words.listsUpdating : words.listsUpdate, async () => {
          const result = await act(() => W.bridge.lists.update(true));
          if (result.ok) W.tell(result.failed?.length ? words.listsFailed : words.listsUpdated);
        }, { busy: updating })),
        h('section', null, h('h3', null, words.listOwn),
          form(async () => {
            const result = await act(() => W.bridge.lists.add({ name: draft('list:name').trim(), url: draft('list:url').trim() }));
            if (result.ok) forget('list:name', 'list:url');
          }, field('list:name', words.listName, (id) => input('list:name', { id })), field('list:url', words.listUrl, (id) => input('list:url', { id, inputmode: 'url' })), button(words.add, null, { type: 'submit', busy: updating }))),
      ],
    });
  }

  const form = (submit, ...children) => h('form.grid', { novalidate: true, onsubmit: (event) => { event.preventDefault(); submit(); } }, children);

  /** "*.ornek.com" alt adları da kapsar. */
  const wildHost = (text) => {
    const wild = text.trim().startsWith('*.');
    const host = W.toHost(wild ? text.trim().slice(2) : text);
    return host && (wild ? `*.${host}` : host);
  };
  function allowlist() {
    const { settings: words } = W.t;
    const { allowlist: list } = state.config;
    const save = (next) => W.run('allowlist', () => W.bridge.allowlist.set(next));
    return item({
      id: 'allowlist', name: words.allow, why: words.allowSummary(list.length),
      detail: () => [h('p', null, words.allowText), W.tokens(list, save), W.adder('allow', words.allowPlaceholder, (host) => save([...list, host]), wildHost)],
    });
  }

  // ------------------------------------------------------------------ bağlantı

  function dns() {
    const { settings: words } = W.t;
    const { dns: saved } = state.config;
    const { providers, latency = {} } = state;
    const nameOf = (id) => providers.find((provider) => provider.id === id)?.name;
    const change = (changes) => W.patch({ dns: changes });
    const measure = () => W.run('dns', async () => {
      W.set({ latency: {} });
      for (const { id } of providers.filter((provider) => provider.id !== 'custom' || saved.customDohUrl)) {
        const { ok, result } = await W.bridge.dns.test(id);
        W.set({ latency: { ...state.latency, [id]: ok && result.ok ? words.dnsMs(result.ms) : words.dnsFail } });
      }
      return { ok: true };
    });
    return item({
      id: 'dns', name: words.dns, why: words.dnsSummary(nameOf(saved.provider), nameOf(saved.fallbackProvider)),
      detail: () => [
        h('p', null, words.dnsText),
        h('ul.table.radio', { role: 'radiogroup', 'aria-label': words.dns }, providers.map((provider) => h('li', { key: provider.id },
          h('button.radio', { type: 'button', role: 'radio', 'aria-checked': provider.id === saved.provider, onclick: () => change({ provider: provider.id, ...(saved.fallbackProvider === provider.id && { fallbackProvider: '' }) }) },
            h('span.dot'), h('span.words', null, h('strong', null, provider.name), h('span', null, provider.note))),
          h('span.dim', null, latency[provider.id] || '')))),
        [saved.provider, saved.fallbackProvider].includes('custom') && field('dns:url', words.dnsUrl, (id) => h('div.join', null,
          input('dns:url', { id, saved: saved.customDohUrl, placeholder: 'https://', inputmode: 'url' }),
          button(W.t.advanced.save, () => change({ customDohUrl: draft('dns:url', saved.customDohUrl).trim() })))),
        h('div.grid', null, field('dns:second', words.dnsSecond, (id) => select({
          id, value: saved.fallbackProvider, change: (fallbackProvider) => change({ fallbackProvider }),
          options: [{ value: '', label: words.dnsNone }, ...providers.filter((provider) => provider.id !== saved.provider).map((provider) => ({ value: provider.id, label: provider.name }))],
        }))),
        toggle({ on: saved.blockAdDomains, title: words.dnsAds, text: words.dnsAdsText, change: (blockAdDomains) => change({ blockAdDomains }) }),
        h('div.acts', null,
          button(words.dnsTest, measure, { busy: state.busy.has('dns') }),
          button(words.dnsClear, async () => { if ((await W.run('cache', () => W.bridge.dns.clearCache())).ok) W.tell(words.dnsCleared); }, { kind: 'quiet' })),
      ],
    });
  }

  function split() {
    const { settings: words } = W.t;
    const { tlsFragment, dpiLearn } = state.config.proxy;
    return item({
      id: 'split', name: words.split, why: words.splitModes[tlsFragment],
      detail: () => [
        h('ul.radio', { role: 'radiogroup', 'aria-label': words.split }, Object.entries(words.splitModes).map(([value, label]) => h('li', { key: value },
          h('button.radio', { type: 'button', role: 'radio', 'aria-checked': value === tlsFragment, onclick: () => W.patch({ proxy: { tlsFragment: value } }) }, h('span.dot'), h('strong', null, label))))),
        toggle({ on: dpiLearn, title: words.learn, text: words.learnText, change: (on) => W.patch({ proxy: { dpiLearn: on } }) }),
      ],
    });
  }

  function allPrograms() {
    const { settings: words } = W.t;
    const on = state.config.network.manageAdapterDns;
    return item({
      id: 'all', name: words.all, why: on ? words.allOn : words.allOff,
      detail: () => [
        h('p', null, words.allText),
        toggle({ on, title: words.allSwitch, disabled: state.busy.has('all'), change: (next) => W.run('all', () => W.bridge.protection.allPrograms(next)) }),
        h('div.grid', null, field('all:adapter', words.allAdapter, (id) => h('div.join', null,
          input('all:adapter', { id, saved: state.config.network.targetAdapter, placeholder: words.allAdapterAuto }),
          button(W.t.advanced.save, () => W.patch({ network: { targetAdapter: draft('all:adapter', state.config.network.targetAdapter).trim() } }))))),
      ],
    });
  }

  const PROXY = ['type', 'host', 'port', 'username', 'password', 'name'].map((name) => `proxy:${name}`);
  function proxies() {
    const { settings: words } = W.t;
    const { upstreams } = state.config;
    const { tested = {} } = state;
    const test = (key, what) => W.run(`test:${key}`, async () => {
      const result = await W.bridge.upstreams.test(what);
      W.set({ tested: { ...state.tested, [key]: result.ok ? words.proxyOk(result.ms) : result.error } });
      return { ok: true };
    });
    const typed = () => ({ type: state.proxyType || 'socks5', ...Object.fromEntries(PROXY.slice(1).map((key) => [key.slice(6), draft(key).trim()])) });
    const text = (name, label, more) => field(`proxy:${name}`, label, (id) => input(`proxy:${name}`, { id, ...more }));
    return item({
      id: 'proxies', name: words.proxies, why: upstreams.length ? words.proxiesSome(upstreams.length) : words.proxiesNone,
      detail: () => [
        h('p', null, words.proxiesText),
        upstreams.length > 0 && h('ul.table', null, upstreams.map((proxy) => h('li', { key: proxy.id },
          h('span', null, h('strong', null, proxy.name), h('span.note', null, `${proxy.type === 'http' ? 'HTTP' : 'SOCKS5'}, ${proxy.host}:${proxy.port}`)),
          h('span.dim', null, tested[proxy.id] || ''),
          button(words.proxyTest, () => test(proxy.id, { id: proxy.id }), { kind: 'quiet', busy: state.busy.has(`test:${proxy.id}`) }),
          button(W.t.settings.certRemove, () => W.run('proxy', () => W.bridge.upstreams.remove(proxy.id)), { kind: 'quiet' })))),
        form(async () => { if ((await W.run('proxy', () => W.bridge.upstreams.add(typed()))).ok) forget(...PROXY); },
          field('proxy:type', words.proxyType, (id) => select({ id, value: state.proxyType || 'socks5', change: (proxyType) => W.set({ proxyType }), options: [{ value: 'socks5', label: 'SOCKS5' }, { value: 'http', label: 'HTTP' }] })),
          text('host', words.proxyHost, { placeholder: '203.0.113.10' }),
          text('port', words.proxyPort, { placeholder: '1080', inputmode: 'numeric' }),
          text('name', `${words.proxyName} (${words.optional})`),
          text('username', `${words.proxyUser} (${words.optional})`),
          text('password', `${words.proxyPassword} (${words.optional})`, { type: 'password' }),
          h('div.acts', null, button(words.proxyAdd, null, { type: 'submit' }), draft('proxy:host') && button(words.proxyTest, () => test('new', typed()), { kind: 'quiet', busy: state.busy.has('test:new') }), h('span.dim', null, tested.new || ''))),
      ],
    });
  }

  function others() {
    const { settings: words } = W.t;
    const { socks, proxy } = state.config;
    const port = (key, value, save) => h('div.join', null, input(key, { id: W.idFor(key), saved: String(value), inputmode: 'numeric' }),
      button(W.t.advanced.save, () => { const next = Number(draft(key, value)); if (next > 0 && next < 65536) save(next); }));
    const line = (name, address) => h('li', { key: name }, h('span', null, h('strong', null, name), h('span.note', null, h('code', null, address))),
      button(W.t.activity.copy, async () => { await W.bridge.app.copy(address); W.tell(W.t.activity.copied); }, { kind: 'quiet' }));
    return item({
      id: 'others', name: words.others, why: socks.enabled ? `SOCKS5 127.0.0.1:${socks.listenPort}` : `HTTP 127.0.0.1:${proxy.listenPort}`,
      detail: () => [
        h('p', null, words.othersText),
        h('ul.table', null, line(words.othersHttp, `127.0.0.1:${proxy.listenPort}`), socks.enabled && line(words.othersSocks, `127.0.0.1:${socks.listenPort}`)),
        h('div.opts', null,
          toggle({ on: socks.enabled, title: words.othersSocks, change: (enabled) => W.patch({ socks: { enabled } }) }),
          toggle({ on: proxy.autoConfigureSystem, title: words.othersAuto, text: words.othersAutoText, change: (on) => W.patch({ proxy: { autoConfigureSystem: on } }) })),
        h('div.grid', null,
          field('port:http', `${words.othersHttp}, ${words.port}`, () => port('port:http', proxy.listenPort, (listenPort) => W.patch({ proxy: { listenPort } }))),
          field('port:socks', `${words.othersSocks}, ${words.port}`, () => port('port:socks', socks.listenPort, (listenPort) => W.patch({ socks: { listenPort } })))),
      ],
    });
  }

  function times() {
    const { settings: words } = W.t;
    const rules = state.config.schedules;
    const plan = state.plan || { days: [1, 2, 3, 4, 5], mode: 'block', from: '09:00', to: '17:00' };
    const setPlan = (changes) => W.set({ plan: { ...plan, ...changes } });
    const order = [1, 2, 3, 4, 5, 6, 0];
    const daysText = (days) => order.filter((day) => days.includes(day)).map((day) => words.days[day]).join(' ');
    return item({
      id: 'times', name: words.times, why: rules.length ? words.timesSome(rules.length) : words.timesNone,
      detail: () => [
        rules.length > 0 && h('ul.table', null, rules.map((rule) => h('li', { key: rule.id },
          h('span', null, h('strong', null, rule.name), h('span.note', null, `${rule.hosts.join(', ')}. ${daysText(rule.days)}, ${rule.from}–${rule.to}. ${rule.mode === 'allow' ? words.timesAllow : words.timesBlock}`)),
          button(W.t.settings.certRemove, () => W.run('times', () => W.bridge.schedules.remove(rule.id)), { kind: 'quiet' }),
          lever(rule.name, rule.enabled, (enabled) => W.run('times', () => W.bridge.schedules.update(rule.id, { enabled })))))),
        form(async () => {
          const result = await W.run('times', () => W.bridge.schedules.add({ ...plan, name: draft('time:name').trim(), hosts: draft('time:hosts').split(/[\s,;]+/).filter(Boolean) }));
          if (result.ok) forget('time:name', 'time:hosts');
        },
        field('time:hosts', words.timesHosts, (id) => input('time:hosts', { id, placeholder: W.t.advanced.aliasPlaceholder })),
        field('time:name', `${words.timesName} (${words.optional})`, (id) => input('time:name', { id })),
        h('div.field.wide', null, h('span.label', null, words.timesDays), h('div.days', { role: 'group', 'aria-label': words.timesDays }, order.map((day) => h('button', {
          type: 'button', key: day, 'aria-pressed': plan.days.includes(day), onclick: () => setPlan({ days: plan.days.includes(day) ? plan.days.filter((other) => other !== day) : [...plan.days, day] }),
        }, words.days[day])))),
        field('time:from', words.timesFrom, (id) => h('input.text', { id, type: 'time', value: plan.from, onchange: (event) => setPlan({ from: event.target.value }) })),
        field('time:to', words.timesTo, (id) => h('input.text', { id, type: 'time', value: plan.to, onchange: (event) => setPlan({ to: event.target.value }) })),
        field('time:mode', words.timesMode, (id) => select({ id, value: plan.mode, change: (mode) => setPlan({ mode }), options: [{ value: 'block', label: words.timesBlock }, { value: 'allow', label: words.timesAllow }] })),
        h('div.acts', null, button(words.timesAdd, null, { type: 'submit' }))),
      ],
    });
  }

  const watch = () => plain('watch', W.t.settings.watch, W.t.settings.watchText, lever(W.t.settings.watch, state.config.checkSites, (checkSites) => W.patch({ checkSites })));

  // -------------------------------------------------------------------- veriler

  function backup() {
    const { settings: words } = W.t;
    const bring = async () => {
      const result = await W.run('file', () => W.bridge.sites.import());
      if (result.ok) W.tell(words.imported(result.added, result.skipped.length));
    };
    const save = async () => { if ((await W.run('file', () => W.bridge.sites.export())).ok) W.tell(words.exported); };
    return plain('backup', words.backup, words.backupText, [button(words.import, bring), button(words.export, save)]);
  }

  function reset() {
    const { settings: words } = W.t;
    return item({
      id: 'reset', name: words.reset, why: words.resetText,
      detail: () => [
        h('p', null, words.resetSure),
        h('div.acts', null,
          button(words.resetDo, async () => { if ((await W.run('reset', () => W.bridge.settings.reset())).ok) { W.set({ open: null }); W.tell(words.resetDone); } }, { kind: 'danger', busy: state.busy.has('reset') }),
          button(words.cancel, () => W.expand('reset'))),
      ],
    });
  }

  function about() {
    const { settings: words } = W.t;
    return item({
      id: 'about', name: words.about, why: words.aboutText(state.version),
      detail: () => [
        h('p', null, words.aboutLong),
        h('p.note', null, words.licencesText),
        h('div.acts', null,
          button(words.project, () => W.bridge.app.openLink('https://github.com/ehabesdev/wayclear')),
          button(words.folder, () => W.bridge.app.openDataFolder(), { kind: 'quiet' })),
      ],
    });
  }

  Object.assign(W, { settingsView: view });
}(window.Wayclear ??= {}));
