'use strict';

/** Başlangıç, bölümler arası geçiş ve çizim. */
(function (W) {
  const { h, draw, state } = W;
  const $ = (id) => document.getElementById(id);
  const TABS = ['sites', 'activity', 'settings'];
  const VIEWS = { sites: W.sitesView, activity: W.activityView, settings: W.settingsView };

  W.paint = () => {
    const root = document.documentElement;
    root.lang = W.language;
    root.dataset.power = W.isOn() ? 'on' : 'off';
    root.dataset.tab = state.tab;

    draw($('brand'), W.brand());
    draw($('tabs'), TABS.map((tab) => h('button', {
      type: 'button', 'aria-current': tab === state.tab ? 'page' : undefined, onclick: () => W.show(tab),
    }, h('span', null, W.t.tabs[tab]))));
    $('tabs').setAttribute('aria-label', W.t.tabs.label);

    const entries = W.items();
    draw($('state'), W.gateStatus(entries));
    draw($('add'), W.gateAdd());
    draw($('gate'), W.gate());

    if (state.tab !== shown) { shown = state.tab; $('scroll').scrollTop = 0; $('view').drawn = []; $('view').replaceChildren(); }
    draw($('view'), VIEWS[state.tab]());

    const { notice } = state;
    draw($('notice'), notice && h('div.notice', { key: notice.text, class: notice.bad ? 'bad' : '' }, h('span', null, notice.text),
      notice.action && h('button.btn.quiet', { type: 'button', onclick: () => { W.dismiss(); notice.action.run(); } }, notice.action.label),
      h('button.x', { type: 'button', 'aria-label': W.t.close, onclick: W.dismiss }, W.icon('close'))));
  };
  let shown = null;

  addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.open && !event.defaultPrevented && !event.target.closest('.add')) W.expand(state.open);
    if (event.ctrlKey && !event.altKey && !event.shiftKey && TABS[Number(event.key) - 1]) W.show(TABS[Number(event.key) - 1]);
  });
  addEventListener('paste', (event) => {
    const text = event.clipboardData.getData('text');
    if (text && !event.target.closest?.('input, textarea')) W.paste(text);
  });
  // Pencere öne gelince yapıştırmaya hazır olsun.
  addEventListener('focus', () => { if (state.tab === 'sites' && !state.open && document.activeElement === document.body) W.focusAdd(); });

  draw($('scene'), W.scene());
  W.load().catch((err) => { $('view').textContent = err.message; });
}(window.Wayclear ??= {}));
