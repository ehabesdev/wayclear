'use strict';

/** Etkinlik: haftanın özeti, sitelere göre döküm, o an geçenler ve teknik günlük. */
(function (W) {
  const { h, state, button, head, item } = W;

  const view = () => [week(), live(), log()];

  function week() {
    const { activity: words } = W.t;
    const { report } = state;
    if (!report) return null;
    const { totals, days } = report;
    const used = totals.uptimeMs > 0 || totals.proxyBlocked > 0 || totals.proxyRequests > 0;
    if (!used) return h('section', { key: 'week' }, head(words.week), h('p.lead', null, words.nothing));

    const minutes = Math.round(totals.uptimeMs / 60_000);
    const sites = report.sites.filter((site) => site.requests || site.requestsBlocked).sort((a, b) => b.requestsBlocked - a.requestsBlocked || b.requests - a.requests).slice(0, 12);
    const clear = async () => { if ((await W.run('clear', () => W.bridge.report.clear())).ok) { state.events.length = 0; W.tell(words.cleared); W.loadReport(); } };
    return h('section', { key: 'week' }, head(words.week, button(words.clearWeek, clear, { kind: 'quiet' })),
      h('p.lead', null, words.sentence(words.hours(Math.floor(minutes / 60), minutes % 60), totals.proxyBlocked, W.number(totals.proxyBlocked))),
      h('div.week', null,
        chart(days),
        sites.length > 0 && h('table', null,
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, words.bySite), h('th', { scope: 'col' }, words.connections), h('th', { scope: 'col' }, words.removed))),
          h('tbody', null, sites.map((site) => h('tr', { key: site.id },
            h('th', { scope: 'row' }, site.host || words.gone), h('td', null, W.number(site.requests)), h('td', null, W.number(site.requestsBlocked))))))));
  }

  /** Günlük çubuklar; sayı çubuğun üstünde yazar, bu yüzden eksen çizgisi gerekmez. */
  function chart(days) {
    const { activity: words, locale } = W.t;
    const most = Math.max(1, ...days.map((day) => day.proxyBlocked));
    const name = (day) => new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(new Date(`${day}T12:00:00`));
    return h('figure.chart', null, h('figcaption', null, words.perDay),
      h('ol', null, days.map((day, index) => h('li', { key: day.day, class: index === days.length - 1 ? 'today' : '' },
        h('span.value', null, day.proxyBlocked ? W.number(day.proxyBlocked) : ''),
        h('span.track', null, h('span.bar-day', { style: { height: `${Math.max(2, 100 * day.proxyBlocked / most)}%` } })),
        h('span.day', null, name(day.day))))));
  }

  const SHOWN = { removed: new Set(['blocked', 'popup']), problems: new Set(['error', 'denied']) };
  const MARK = { blocked: 'open', popup: 'open', filtered: 'open', error: 'blocked', denied: 'blocked' };

  function live() {
    const { activity: words } = W.t;
    const events = state.events.filter((event) => !SHOWN[state.filter] || SHOWN[state.filter].has(event.action)).slice(0, 60);
    return h('section', { key: 'live' }, head(words.now, W.choice({
      label: words.show, value: state.filter, change: (filter) => W.set({ filter }),
      options: [{ value: 'all', label: words.all }, { value: 'removed', label: words.onlyRemoved }, { value: 'problems', label: words.onlyProblems }],
    })),
    events.length === 0 && h('p.empty', null, state.status.active ? words.nowEmpty : words.nowOff),
    h('ul.events', null, events.map((event) => h('li', { key: event.key, title: event.detail || undefined },
      h('time', null, W.clock(event.at)),
      W.sign(MARK[event.action] || 'idle'),
      h('span.name', null, event.host),
      h('span.why', null, event.via ? words.events.via(event.via) : words.events[event.action] || event.action, words.reasons[event.code] ? `, ${words.reasons[event.code]}` : ''),
      h('span.dim', null, event.count > 1 ? `${W.number(event.count)}×` : '')))));
  }

  function log() {
    const { activity: words } = W.t;
    return h('ul.settings', { key: 'log' }, item({
      id: 'log', name: words.log, why: words.logText,
      detail: () => {
        if (!state.log.length) loadLog();
        const text = state.log.map((entry) => `${new Date(entry.ts).toISOString().slice(11, 23)} ${entry.level.toUpperCase().padEnd(5)} [${entry.scope}] ${entry.message}${entry.meta ? ` ${JSON.stringify(entry.meta)}` : ''}`).join('\n');
        return [
          h('pre.log', { tabindex: 0, created: (el) => { el.scrollTop = el.scrollHeight; } }, text),
          h('div.acts', null,
            button(words.copy, async () => { await W.bridge.app.copy(text); W.tell(words.copied); }),
            button(words.folder, () => W.bridge.logs.reveal()),
            button(words.clear, async () => { await W.bridge.logs.clear(); W.set({ log: [] }); }, { kind: 'quiet' })),
        ];
      },
    }));
  }
  let loading = false;
  async function loadLog() {
    if (loading) return;
    loading = true;
    const { ok, entries } = await W.bridge.logs.recent(400);
    if (ok && entries.length) W.set({ log: entries });
    loading = false;
  }

  Object.assign(W, { activityView: view });
}(window.Wayclear ??= {}));
