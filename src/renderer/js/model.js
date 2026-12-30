'use strict';

/**
 * Arayüzün bildiği her şey ve ana süreçle konuşan işlevler.
 * Bir şey değişince `refresh()` çağrılır; çizim bir sonraki karede bir kez yapılır.
 */
(function (W) {
  const { bridge } = window;
  const EVENTS_KEPT = 200;
  const NOTICE_MS = 7000;
  /** Site açılmıyor ya da bakılması gereken bir değişiklik var. */
  const PROBLEMS = new Set(['moved', 'down', 'country', 'no-site', 'cut', 'bad-certificate', 'unreachable']);

  const state = {
    ready: false,
    config: null, status: null, health: {}, lists: null,
    services: [], presets: [], providers: [], version: '', dataFolder: '',
    tab: 'sites',
    open: null,            // açık satırın kimliği
    leaving: null,         // kapanışı süren satır
    advanced: false,       // açık satırda "Gelişmiş" de açık mı
    wanted: null,          // düğmeye basıldı, sonuç bekleniyor
    today: {},             // site kimliği → bugün temizlenen reklam
    report: null,
    events: [], filter: 'all',
    log: [],
    notice: null,
    busy: new Set(),       // süren işlerin adları
    hidden: new Set(),     // kullanıcının kapattığı uyarılar
    hint: null,            // ekleme alanının altındaki yazı
  };

  let queued = false;
  function refresh() {
    if (queued || !state.ready) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; W.paint(); });
  }

  const set = (changes) => { Object.assign(state, changes); refresh(); };

  // ------------------------------------------------------------ açılış, olaylar

  async function load() {
    const { ok, language, ...all } = await bridge.app.start();
    if (!ok) throw new Error(all.error);
    Object.assign(state, all);
    W.language = language;
    state.ready = true;
    countToday();
    refresh();

    bridge.on('status', (status) => {
      const turned = status.active !== state.status.active;
      set({ status });
      if (turned) loadReport();
    });
    bridge.on('config', ({ config, language: next }) => {
      const translated = next !== W.language;
      W.language = next;
      set({ config });
      if (translated) retranslate();
    });
    bridge.on('health', (health) => { settle(health); set({ health }); });
    bridge.on('lists', (lists) => set({ lists }));
    bridge.on('traffic', receive);
    bridge.on('log', (entries) => { if (state.open === 'log') set({ log: [...state.log, ...entries].slice(-400) }); });
  }

  /** Ana süreçten gelen hazır metinler dil değişince yeniden istenir. */
  async function retranslate() {
    const { ok, ...all } = await bridge.app.start();
    if (ok) set({ status: all.status, health: all.health, lists: all.lists, services: all.services, presets: all.presets, providers: all.providers });
  }

  /** Sıradan ad sorguları listeyi doldurmasın. */
  const ROUTINE = new Set(['resolved', 'cached', 'pinned', 'stripped']);
  function receive(batch) {
    let ads = false;
    for (const event of batch) {
      if (event.kind === 'dns' && ROUTINE.has(event.action)) continue;
      ads ||= event.action === 'blocked' || event.action === 'popup';
      const host = event.host || event.name;
      const last = state.events[0];
      if (last && last.host === host && last.action === event.action) { last.at = event.at || last.at; last.count += 1; } else {
        state.events.unshift({ key: `${event.at}:${Math.random()}`, host, action: event.action, at: event.at || Date.now(), detail: event.detail || '', code: event.code, via: event.via, count: 1 });
      }
    }
    state.events.length = Math.min(state.events.length, EVENTS_KEPT);
    if (ads) countSoon();
    if (state.tab === 'activity') refresh();
  }

  let countTimer = null;
  function countSoon() {
    countTimer ??= setTimeout(() => { countTimer = null; countToday(); if (state.tab === 'activity') loadReport(); }, 2500);
  }
  async function countToday() {
    const { ok, report } = await bridge.report.summary(1);
    if (ok) set({ today: Object.fromEntries(report.sites.map((site) => [site.id, site.requestsBlocked])) });
  }
  async function loadReport() {
    const { ok, report } = await bridge.report.summary(7);
    if (ok) set({ report });
  }

  // ------------------------------------------------------------- site satırları

  /**
   * Hazır paketin adresleri tek satırda toplanır; kullanıcının gözünde Discord
   * beş adres değil, bir sitedir.
   */
  function items() {
    const packs = new Map();
    const out = [];
    for (const site of state.config.sites) {
      const service = site.bundleId && state.services.find(({ id }) => id === site.bundleId);
      if (!service) { out.push(item(site.id, site.host, [site], site)); continue; }
      if (packs.has(service.id)) { packs.get(service.id).sites.push(site); continue; }
      const pack = item(`pack:${service.id}`, service.name, [site], site);
      pack.service = service;
      packs.set(service.id, pack);
      out.push(pack);
    }
    for (const pack of packs.values()) {
      pack.main = pack.service.domains.map((host) => pack.sites.find((site) => site.host === host)).find(Boolean) || pack.sites[0];
    }
    return out.map(judge);
  }

  const item = (id, name, sites, main) => ({ id, name, sites, main });

  function judge(entry) {
    const { main, sites } = entry;
    const result = state.health[main.id] || null;
    return Object.assign(entry, {
      result,
      checking: Boolean(result?.checking),
      paused: !main.enabled,
      passes: main.access.mode !== 'off',
      cleans: main.adblock.enabled,
      ads: sites.reduce((sum, site) => sum + (state.today[site.id] || 0), 0),
      problem: main.enabled && PROBLEMS.has(result?.state) ? result.state : null,
      host: main.aliases?.at(-1) || main.host,
    });
  }

  // ------------------------------------------------------------------- işler

  /** Sonucu bildirir; hata olursa kullanıcıya gösterilir. */
  async function run(name, work) {
    if (state.busy.has(name)) return { ok: false };
    state.busy.add(name);
    refresh();
    try {
      const result = await work();
      if (!result.ok && !result.cancelled) tell(result.error || W.t.failed, { bad: true });
      return result;
    } finally {
      state.busy.delete(name);
      refresh();
    }
  }

  let noticeTimer = null;
  /** Pencerenin altında kısa bildirim. @param {{ bad?: boolean, action?: { label: string, run: Function } }} [more] */
  function tell(text, more = {}) {
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => set({ notice: null }), NOTICE_MS);
    set({ notice: { text, ...more } });
  }
  const dismiss = () => { clearTimeout(noticeTimer); set({ notice: null }); };

  async function power(on = !state.status.active, work = on ? bridge.protection.start : bridge.protection.stop) {
    if (state.wanted !== null) return;
    set({ wanted: on });
    const result = await work();
    const { status } = await bridge.app.status();
    set({ wanted: null, status });
    if (!result.ok) tell(result.error || W.t.failed, { bad: true });
  }

  const pause = () => power(false, bridge.protection.pause);

  /** Yazılanı sade bir adrese çevirir; adres değilse boş döner. */
  function toHost(text) {
    const host = text.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].replace(/^www\./, '').replace(/:\d+$/, '').replace(/\.$/, '');
    return /^([\p{L}\d]([\p{L}\d_-]*[\p{L}\d])?\.)+[\p{L}][\p{L}\d-]*$/u.test(host) ? host : '';
  }

  /** Türkçe klavyeyle büyük harfle yazılan "İNSTAGRAM" da "Instagram" sayılır. */
  const plain = (text) => text.trim().toLowerCase().replace(/ı|i\u0307/g, 'i');

  let hintTimer = null;
  function hint(text, kind = '') {
    clearTimeout(hintTimer);
    if (text && kind !== 'bad') hintTimer = setTimeout(() => set({ hint: null }), 9000);
    set({ hint: text ? { text, kind } : null });
  }

  /** Eklenen sitenin ilk sonucu, ekleme alanının altında bildirilir. */
  let awaited = null;
  function settle(health) {
    if (!awaited) return;
    const result = health[awaited.id];
    if (!result || result.checking) return;
    if (PROBLEMS.has(result.state)) hint(W.t.add.problem(awaited.name)); else if (state.status.active) hint(W.t.add.works(awaited.name));
    awaited = null;
  }

  /**
   * Adres ya da hazır paketin adı eklenir. İlk siteyle birlikte program da açılır;
   * sonradan elle kapatıldıysa açmak kullanıcıya bırakılır.
   */
  async function add(text) {
    const typed = text.trim();
    if (!typed) { hint(W.t.add.empty, 'bad'); return false; }
    const host = toHost(typed);
    const service = state.services.find(({ name, domains }) => domains[0] === host || plain(name) === plain(typed));
    if (!service && !host) { hint(W.t.add.invalid, 'bad'); return false; }

    const first = state.config.sites.length === 0;
    const known = items().find((entry) => (service ? entry.service?.id === service.id : entry.sites.some((site) => site.host === host || site.aliases.includes(host))));
    if (known) { hint(W.t.add.already(known.name)); return known.id; }
    if (service) {
      const result = await bridge.services.add(service.id);
      if (!result.ok) { hint(result.error, 'bad'); return false; }
    } else {
      const result = await bridge.sites.add({ host });
      if (!result.ok) { hint(result.error, 'bad'); return false; }
    }
    const fresh = await bridge.app.start();
    if (fresh.ok) Object.assign(state, { config: fresh.config, health: fresh.health });
    const added = items().find((entry) => (service ? entry.service?.id === service.id : entry.main.host === host));
    const name = service?.name || host;
    awaited = added && { id: added.main.id, name };
    set({ open: null });
    if (first && !state.status.active) await power(true);
    if (state.status.active) hint(W.t.add.trying(name)); else hint(W.t.add.addedOff(name));
    return added?.id || true;
  }

  async function remove(entry) {
    const { sites, service, name } = entry;
    set({ open: null });
    const result = service ? await bridge.services.remove(service.id) : await bridge.sites.remove(sites[0].id);
    if (!result.ok) { tell(result.error || W.t.failed, { bad: true }); return; }
    tell(W.t.sites.removed(name), {
      action: { label: W.t.sites.undo, run: () => run('undo', () => bridge.sites.restore(sites)) },
    });
  }

  /** Paketin bütün adreslerine uygulanır. */
  const change = (entry, changes) => run(`change:${entry.id}`, async () => {
    const results = await Promise.all(entry.sites.map((site) => bridge.sites.update(site.id, changes)));
    return results.find(({ ok }) => !ok) || { ok: true };
  });

  const check = (entry) => run(`check:${entry.id}`, () => bridge.sites.check(entry.main.id));
  const follow = (entry) => run(`check:${entry.id}`, () => bridge.sites.follow(entry.main.id, entry.result.movedTo));
  const patch = (partial) => run('settings', () => bridge.settings.patch(partial));

  async function diagnose(entry) {
    const { ok, result } = await run(`why:${entry.id}`, () => bridge.sites.diagnose(entry.host));
    if (ok) { state.reasons = { ...state.reasons, [entry.id]: result }; expand(entry.id, true); }
  }

  /** Windows kendi penceresinde onay ister. */
  async function installCertificate() {
    const result = await run('certificate', () => bridge.certificate.install());
    if (result.ok) tell(W.t.certificate.installed);
    return result;
  }

  // ----------------------------------------------------------------- gezinme

  function show(tab) {
    if (tab === state.tab) return;
    set({ tab, open: null, advanced: false });
    if (tab === 'activity') loadReport();
  }

  let leavingTimer = null;
  function expand(id, keep = false) {
    if (state.open === id) {
      if (keep) return refresh();
      clearTimeout(leavingTimer);
      leavingTimer = setTimeout(() => set({ leaving: null }), 260);
      return set({ open: null, leaving: id, advanced: false });
    }
    return set({ open: id, leaving: state.open, advanced: false });
  }

  Object.assign(W, {
    state, set, refresh, load, items, run, tell, dismiss, power, pause, hint, toHost, plain, add, remove, change, check, follow, patch,
    diagnose, installCertificate, show, expand, loadReport, bridge,
  });
}(window.Wayclear ??= {}));
