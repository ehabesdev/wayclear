'use strict';

/** Her ekranda aynı olan parçalar. */
(function (W) {
  const { h, icon, sign } = W;

  const number = (value) => new Intl.NumberFormat(W.t.locale).format(value);
  const date = (at) => new Intl.DateTimeFormat(W.t.locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(at);
  const clock = (at) => new Intl.DateTimeFormat(W.t.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  const seconds = (ms) => W.t.sites.seconds(new Intl.NumberFormat(W.t.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.max(0.1, ms / 1000)));

  /** @param {{ kind?: 'main'|'quiet'|'danger', name?: string, icon?: string, busy?: boolean, disabled?: boolean, type?: string }} [more] */
  const button = (label, onclick, more = {}) => h('button.btn', {
    type: more.type || 'button', class: more.kind, onclick: more.busy ? null : onclick,
    'aria-disabled': more.busy ? true : undefined, disabled: more.disabled, 'aria-label': more.name,
  }, more.icon && icon(more.icon), label);

  const head = (title, end) => h('div.head', null, h('h2', null, title), end && h('span.end', null, end));

  /** Yazılı aç/kapa düğmesi. */
  const toggle = ({ on, title, text, change, disabled }) => h('button.opt', {
    type: 'button', role: 'switch', 'aria-checked': on, disabled, onclick: () => change(!on),
  }, h('span.tog'), h('span.words', null, h('strong', null, title), text && h('span', null, text)));

  /** Birkaç seçenekten biri. */
  const choice = ({ value, options, change, label }) => h('div.pick', { role: 'radiogroup', 'aria-label': label },
    options.map((option) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': option.value === value, tabindex: option.value === value ? 0 : -1,
      lang: option.lang, onclick: () => change(option.value), onkeydown: move,
    }, option.label)));

  /** Ok tuşları seçenekler arasında gezdirir. */
  function move(event) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const all = [...event.currentTarget.parentNode.children];
    const next = all[(all.indexOf(event.currentTarget) + step + all.length) % all.length];
    next.focus();
    next.click();
  }

  let ids = 0;
  const fieldIds = new Map();
  const idFor = (key) => { if (!fieldIds.has(key)) fieldIds.set(key, `f${ids += 1}`); return fieldIds.get(key); };

  /** Etiketli giriş. `key` ekranda tektir; `control` etikete bağlanan `id` ile çağrılır. */
  const field = (key, label, control, text) => h('div.field', null,
    h('label', { for: idFor(key) }, label), control(idFor(key)), text && h('p.note', null, text));

  const select = ({ id, value, options, change, label }) => h('span.select', null,
    h('select', { id, value, 'aria-label': label, onchange: (event) => change(event.target.value) },
      options.map((option) => h('option', { value: option.value, key: option.value }, option.label))),
    icon('down'));

  // Kaydedilmemiş yazılar; ekran yeniden çizilse de kaybolmaz.
  const drafts = new Map();
  const input = (key, props = {}) => {
    const { saved = '', ...rest } = props;
    return h(rest.rows ? 'textarea.text' : 'input.text', {
      spellcheck: 'false', autocomplete: 'off', ...rest, id: rest.id || idFor(key), value: drafts.has(key) ? undefined : saved,
      created: (el) => { if (drafts.has(key)) el.value = drafts.get(key); },
      oninput: (event) => { drafts.set(key, event.target.value); W.refresh(); },
    });
  };
  const draft = (key, saved = '') => (drafts.has(key) ? drafts.get(key) : saved);
  const forget = (...keys) => { for (const key of keys) { drafts.delete(key); const el = document.getElementById(idFor(key)); if (el) el.value = ''; } };

  /**
   * Açılıp kapanan satır; siteler de ayarlar da aynı parçadır.
   * @param {object} row  `end` sağdaki yazı, `action` düğmesi, `detail` açılınca çizilen içerik
   */
  function item({ id, mark, name, why, end, action, detail, kind, told }) {
    const { open, leaving } = W.state;
    const isOpen = open === id;
    const key = `row-${id}`;
    return h('li.item', { key: id, 'data-id': id, class: [kind, isOpen && 'open', told && 'told'].filter(Boolean).join(' ') },
      h('div.row', null,
        detail && h('button.cover', { type: 'button', 'aria-expanded': isOpen, 'aria-controls': `${key}-more`, 'aria-labelledby': `${key}-name ${key}-why`, onclick: () => toggleRow(id) }),
        mark && sign(mark),
        h('span.name', { id: `${key}-name` }, name),
        h('span.why', { id: `${key}-why` }, why),
        h('span.end', null, action || end),
        h('span.chev', null, detail && icon('down'))),
      detail && h('div.more', { id: `${key}-more` }, (isOpen || leaving === id) && h('div.inner', null, detail())));
  }

  function toggleRow(id) {
    W.expand(id);
    if (W.state.open === id) reveal(id);
  }

  /** Açılan satırı, açılma bitince görünür yere kaydırır. */
  function reveal(id, block = 'nearest') {
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => document.querySelector(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block, behavior: calm ? 'auto' : 'smooth' }), calm ? 30 : 260);
  }

  Object.assign(W, { number, date, clock, seconds, button, head, toggle, choice, field, select, input, draft, forget, item, idFor, reveal });
}(window.Wayclear ??= {}));
