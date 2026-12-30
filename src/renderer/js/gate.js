'use strict';

/**
 * Üst şerit: durum cümlesi, kapı ve ekleme alanı. Kapı, adını girilmez
 * işaretinden alır: çubuğu yataysa yol kapalıdır, çeyrek tur dönünce yarığı
 * yolla hizalanır.
 */
(function (W) {
  const { h, icon, state } = W;

  /** Düğmeye basılınca sonuç beklenmeden döner; olmazsa geri gelir. */
  const isOn = () => state.wanted ?? state.status.active;
  const isPaused = () => !isOn() && Boolean(state.status.pausedUntil);

  function sentence(entries) {
    const { gate } = W.t;
    if (!isOn() && state.status.lastError) return state.status.lastError;
    if (isPaused()) return [gate.pausedText(W.clock(state.status.pausedUntil)), state.config.network.manageAdapterDns && gate.pausedAsk].filter(Boolean).join(' ');
    if (!entries.length) return gate.noSites;
    if (!isOn()) return gate.offText;
    const used = entries.filter((entry) => !entry.paused);
    const bad = used.filter((entry) => entry.problem).length;
    const known = used.filter((entry) => entry.result?.state).length;
    if (bad) return known - bad ? gate.someBad(known - bad, bad) : gate.onlyBad(bad);
    return known === used.length && known ? gate.allFine(known) : gate.untried(used.length);
  }

  function status(entries) {
    const { gate } = W.t;
    const on = isOn();
    const failed = !on && state.wanted === null && state.status.lastError;
    return [
      h('div', { 'aria-live': 'polite' },
        h('h1', null, failed ? gate.failed : on ? gate.on : isPaused() ? gate.paused : gate.off),
        h('p', null, sentence(entries))),
      h('div.powers', null,
        h('button.btn.power', { type: 'button', class: on || !entries.length ? '' : 'main', 'aria-disabled': state.wanted !== null || undefined, onclick: () => W.power() },
          state.wanted === null ? (on ? gate.turnOff : gate.turnOn) : (on ? gate.opening : gate.closing)),
        // İki düğme aynı yerde durur; çift tıklama duraklatıp hemen vazgeçmesin.
        on && state.wanted === null && h('button.btn.quiet', { type: 'button', key: 'pause', title: gate.pauseTitle, onclick: ({ detail }) => { if (detail < 2) W.pause(); } }, gate.pause),
        isPaused() && h('button.btn.quiet', { type: 'button', key: 'stay', onclick: ({ detail }) => { if (detail < 2) W.power(false); } }, gate.stayOff)),
    ];
  }

  // --------------------------------------------------------------- ekleme alanı

  let typed = '';
  let listing = false;

  /** Hazır paketler; yazılana uyan ve zaten listede olan siteler en üstte. */
  function suggestions() {
    const { add: words } = W.t;
    const word = W.plain(typed);
    const host = W.toHost(typed);
    const fits = (name, hosts) => W.plain(name).includes(word) || hosts.some((other) => other === host || other.includes(word));
    const own = W.items();
    return [
      ...own.filter((entry) => word && fits(entry.name, entry.sites.flatMap((site) => [site.host, ...site.aliases])))
        .map(({ id, name }) => ({ id, name, text: words.onList, pick: () => reveal(id) })),
      ...state.services.filter(({ id, name, domains }) => !own.some((entry) => entry.service?.id === id) && fits(name, domains))
        .map(({ id, name, domainCount }) => ({ id, name, text: words.addresses(domainCount), pick: () => submit(name) })),
    ];
  }

  /** Listede olan siteyi açar. */
  function reveal(id) {
    setText('');
    list(false);
    W.show('sites');
    if (state.open !== id) W.expand(id);
    W.reveal(id);
  }

  const list = (open) => { if (listing !== open) { listing = open; W.refresh(); } };
  const setText = (value) => { typed = value; const el = document.getElementById('address'); if (el.value !== value) el.value = value; W.refresh(); };

  async function submit(text) {
    const id = await W.run('add', async () => ({ ok: true, id: await W.add(text) }));
    if (!id.id) { document.getElementById('address').focus(); return; }
    setText('');
    list(false);
    W.show('sites');
    W.set({ told: id.id });
    W.reveal(id.id);
    setTimeout(() => W.set({ told: null }), 1800);
  }

  /** Adres pencerenin neresine yapıştırılırsa yapıştırılsın buraya düşer. */
  function paste(text) {
    W.show('sites');
    setText(text.trim().slice(0, 300));
    W.paint();   // alan öteki bölümlerde gizlidir, gizliyken odak almaz
    document.getElementById('address').focus();
  }

  /** Ok tuşları öneriler arasında, Esc yazı alanına götürür. */
  function steer(event) {
    if (event.key === 'Escape') { list(false); document.getElementById('address').focus(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    list(true);
    requestAnimationFrame(() => {
      const all = [document.getElementById('address'), ...document.querySelectorAll('.suggest button')];
      all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
    });
  }

  function add() {
    const { add: words } = W.t;
    const found = listing ? suggestions() : [];
    const note = state.hint || { text: words.hint, kind: '' };
    return h('form', {
      onsubmit: (event) => { event.preventDefault(); submit(typed); },
      onkeydown: steer,
      onfocusout: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) list(false); },
      novalidate: true,
    },
    h('label', { for: 'address' }, words.label),
    h('div.box', { class: typed.trim() ? 'ready' : '' },
      h('input', {
        id: 'address', autocomplete: 'off', spellcheck: 'false', placeholder: words.placeholder,
        'aria-describedby': 'hint', 'aria-invalid': note.kind === 'bad', 'aria-expanded': found.length > 0, 'aria-controls': 'suggest', role: 'combobox',
        oninput: (event) => { typed = event.target.value; listing = Boolean(typed.trim()); if (state.hint) W.hint(null); W.refresh(); },
        onclick: () => list(true),
      }),
      h('button', { type: 'submit' }, words.button)),
    found.length > 0 && h('div.suggest', { id: 'suggest', role: 'group', 'aria-label': words.ready },
      found.map(({ id, name, text, pick }) => h('button', { type: 'button', key: id, onclick: pick }, h('strong', null, name), h('span', null, text)))),
    h('p.hint', { id: 'hint', 'aria-live': 'polite', class: note.kind }, note.text));
  }

  // ------------------------------------------------------------------- çizimler

  const SHORE = 'M-33 -40V47.740A9 9 0 0 1 -37.330 55.440A72 72 0 0 0 -37.330 178.560A9 9 0 0 1 -33 186.260V190A22 22 0 0 1 -55 212H-12000';
  const BASIN = 'M0 45A72 72 0 0 1 0 189A72 72 0 0 1 0 45Z';
  const LEFT = 'M-13 -51.970A5 5 0 0 0 -19.640 -56.700A60 60 0 0 0 -19.640 56.700A5 5 0 0 0 -13 51.970Z';
  const RIGHT = 'M13 -51.970A5 5 0 0 1 19.640 -56.700A60 60 0 0 1 19.640 56.700A5 5 0 0 1 13 51.970Z';
  const DISC = 'M0 -60A60 60 0 0 1 0 60A60 60 0 0 1 0 -60ZM-9 -37A4 4 0 0 0 -13 -33V33A4 4 0 0 0 -9 37H9A4 4 0 0 0 13 33V-33A4 4 0 0 0 9 -37Z';
  const depths = (d) => ['s3', 's2', 's1', 'coast'].map((name) => h(`path.${name}`, { d }));

  /** İki kıyı ve aralarından geçen yol. */
  const scene = () => h('svg.scene', { 'aria-hidden': 'true' },
    h('defs', null,
      h('linearGradient', { id: 'mouth', gradientUnits: 'userSpaceOnUse', x1: 0, y1: 178, x2: 0, y2: 232 },
        h('stop.m1', { offset: 0 }), h('stop.m2', { offset: 0.35 }), h('stop.m3', { offset: 0.7 }), h('stop.m4', { offset: 1 })),
      h('clipPath', { id: 'shut' },
        h('rect.flap.l', { x: -100, y: -40, width: 100, height: 280 }), h('rect.flap.r', { y: -40, width: 100, height: 280 }))),
    h('path.way', { d: 'M-90 -40H90V179H-90Z' }),
    h('path', { fill: 'url(#mouth)', d: 'M-110 178H110V232H-110Z' }),
    [1, -1].map((side) => h('g', { transform: `scale(${side} 1)` }, depths(SHORE), h('path.land', { d: `${SHORE}V-40Z` }))),
    h('g', { 'clip-path': 'url(#shut)' },
      h('path.deep', { d: `${BASIN}M-100 212H100V232H-100Z` }),
      depths(`${BASIN}M-100 212H100`),
      h('path.land', { 'fill-rule': 'evenodd', d: `M-100 -40H100V212H-100Z${BASIN}` })));

  const gate = () => h('button.gate', { type: 'button', role: 'switch', 'aria-checked': isOn(), 'aria-label': 'Wayclear', onclick: () => W.power() },
    h('svg', { viewBox: '-60 -60 120 120', 'aria-hidden': 'true' },
      h('circle.ring', { r: 65 }),
      h('g.turn', null, h('path.slot', { d: 'M-13 -52H13V52H-13Z' })),
      h('g.lift', null, h('g.turn', null,
        h('path.l', { d: LEFT }), h('path.r', { d: RIGHT }), h('path.shine', { d: LEFT + RIGHT }),
        h('g.cap', { 'fill-rule': 'evenodd' }, h('path.l', { d: DISC }), h('path.shine', { d: DISC }))))));

  /** Pencere başlığındaki marka da durumu gösterir. */
  const brand = () => [
    h('svg', { viewBox: '-60 -60 120 120', width: 20, height: 20, 'aria-hidden': 'true' },
      h('g.turn', null, h('path', { d: LEFT + RIGHT }), h('path.cap', { 'fill-rule': 'evenodd', d: DISC }))),
    'Wayclear',
  ];

  Object.assign(W, { isOn, gateStatus: status, gateAdd: add, scene, gate, brand, paste, focusAdd: () => document.getElementById('address')?.focus(), icon });
}(window.Wayclear ??= {}));
