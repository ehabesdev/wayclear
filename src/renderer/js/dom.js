'use strict';

/**
 * Ekran her değişiklikte baştan tarif edilir (`h`), sayfada yalnızca değişen
 * yerler güncellenir (`draw`). Böylece yazılan metin, odak ve geçişler korunur.
 */
(function (W) {
  const SVG = 'http://www.w3.org/2000/svg';
  /** Öznitelik değil, nesne özelliği olarak yazılanlar. */
  const AS_PROPERTY = new Set(['value', 'checked', 'disabled', 'hidden', 'readOnly', 'selected']);

  /**
   * @param {string} selector  "button.btn.main"
   * @param {object} [props]   `key` satırları eşler, `on…` olayları bağlar, `created` düğüm eklenince çağrılır
   */
  function h(selector, props, ...children) {
    const [tag, ...classes] = selector.split('.');
    return {
      tag,
      props: { ...props, class: [...classes, props?.class].filter(Boolean).join(' ') || undefined },
      children: tidy(children),
    };
  }

  /** Atlanan çocuk boş metin olur; kardeşlerinin sırası değişmez. */
  const tidy = (children) => children.flat(Infinity).map((child) => (
    child !== null && typeof child === 'object' ? child : { text: typeof child === 'string' || typeof child === 'number' ? String(child) : '' }
  ));

  /** `host` düğümünün içini `nodes` tarifine göre günceller. */
  function draw(host, ...nodes) {
    const next = tidy(nodes);
    reconcile(host, host.drawn || [], next, host.namespaceURI === SVG);
    host.drawn = next;
  }

  const keyOf = (node, index) => (node.props?.key !== undefined ? `k:${node.props.key}` : `${index}:${node.tag || '#'}`);

  function reconcile(parent, before, after, svg) {
    const old = new Map(before.map((node, index) => [keyOf(node, index), node]));
    after.forEach((node, index) => {
      const key = keyOf(node, index);
      const previous = old.get(key);
      if (previous && previous.tag === node.tag) { old.delete(key); update(previous, node, svg); } else node.el = create(node, svg);
    });
    // Önce gidenler silinir; kalanlar yerinden oynamazsa odak da kaybolmaz.
    for (const node of old.values()) node.el.remove();
    let cursor = parent.firstChild;
    for (const node of after) {
      if (node.el === cursor) cursor = cursor.nextSibling;
      else parent.insertBefore(node.el, cursor);
    }
    for (const node of after) if (node.fresh) { node.fresh = false; node.props?.created?.(node.el); }
  }

  function create(node, svg) {
    if (node.text !== undefined) return document.createTextNode(node.text);
    const inside = svg || node.tag === 'svg';
    const el = inside ? document.createElementNS(SVG, node.tag) : document.createElement(node.tag);
    for (const [name, value] of Object.entries(node.props)) if (name !== 'value') set(el, name, value);
    reconcile(el, [], node.children, inside);
    // Seçenekler eklenmeden <select> değerini tutmaz.
    if (node.props.value !== undefined) el.value = node.props.value;
    node.fresh = true;
    return el;
  }

  function update(previous, node, svg) {
    node.el = previous.el;
    if (node.text !== undefined) {
      if (node.text !== previous.text) node.el.data = node.text;
      return;
    }
    for (const name of Object.keys(previous.props)) if (!(name in node.props)) set(node.el, name, undefined);
    for (const [name, value] of Object.entries(node.props)) {
      if (name !== 'value' && value !== previous.props[name]) set(node.el, name, value);
    }
    reconcile(node.el, previous.children, node.children, svg || node.tag === 'svg');
    // Kullanıcının yazdığı, tarifteki değer değişmedikçe ezilmez.
    if (node.props.value !== undefined && node.props.value !== previous.props.value) node.el.value = node.props.value;
  }

  function set(el, name, value) {
    if (name === 'key' || name === 'created') return;
    // Biçim nesne olarak verilir; güvenlik kuralı `style` özniteliğine izin vermez.
    if (name === 'style') { for (const [key, part] of Object.entries(value || {})) el.style.setProperty(key, part); return; }
    if (name.startsWith('on')) el[name] = value || null;
    else if (AS_PROPERTY.has(name)) el[name] = value ?? false;
    else if (name.startsWith('aria-') && typeof value === 'boolean') el.setAttribute(name, String(value));
    else if (value === undefined || value === null || value === false) el.removeAttribute(name);
    else el.setAttribute(name, value === true ? '' : value);
  }

  // --------------------------------------------------------------- çizimler

  const ICONS = {
    down: 'M5.500 8 10 12.500 14.500 8',
    open: 'M8.500 4.500H6A1.800 1.800 0 0 0 4.200 6.300V14A1.800 1.800 0 0 0 6 15.800H13.700A1.800 1.800 0 0 0 15.500 14V11.500M12 4.200H15.800V8M15.500 4.500L9.500 10.500',
    retry: 'M15.700 8.200A6 6 0 1 0 16 11.200M16 4.500V8.300H12.200',
    close: 'M6 6L14 14M14 6L6 14',
    remove: 'M4 5.800H16M8 5.800V4.300A.8 .8 0 0 1 8.800 3.500H11.200A.8 .8 0 0 1 12 4.300V5.800M5.500 5.800L6.100 15A1.500 1.500 0 0 0 7.600 16.500H12.400A1.500 1.500 0 0 0 13.900 15L14.500 5.800M8.500 9V13.300M11.500 9V13.300',
  };
  const icon = (name) => h('svg.icon', { viewBox: '0 0 20 20', 'aria-hidden': 'true' }, h('path', { d: ICONS[name] }));

  const LEAVES = 'M10 2.330A.9 .9 0 0 0 8.840 1.460A11 11 0 0 0 8.840 22.540A.9 .9 0 0 0 10 21.670ZM14 2.330A.9 .9 0 0 1 15.160 1.460A11 11 0 0 1 15.160 22.540A.9 .9 0 0 1 14 21.670Z';
  const BAR = 'M12 1A11 11 0 0 1 12 23A11 11 0 0 1 12 1ZM10 6V18H14V6Z';
  /**
   * Durum işareti, logonun küçüğüdür.
   * @param {'open'|'blocked'|'wait'|'idle'} is  dik yarık: yol açık; yatay çubuk: bakmak gerek; halka: bekliyor
   */
  const sign = (is) => h('svg.sign', { viewBox: '0 0 24 24', 'aria-hidden': 'true', 'data-is': is },
    h('g.turn', null, h('path', { d: LEAVES }), h('path.cap', { 'fill-rule': 'evenodd', d: BAR })),
    h('circle.ring', { cx: 12, cy: 12, r: 9 }));

  Object.assign(W, { h, draw, icon, sign });
}(window.Wayclear ??= {}));
