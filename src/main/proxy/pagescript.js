'use strict';

/**
 * Süzülen her sayfanın ve gömülü oynatıcının içinde çalışan betik.
 *
 * `inPage` tarayıcıda çalışır; kaynak metni alınıp sayfanın en başına konur.
 * Bu yüzden dışarıdaki hiçbir değişkeni kullanamaz, her şey `o` ile gelir.
 * Yorumları yalnızca kendi satırında durur, sayfaya gönderilirken atılır.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Oturum açma, ödeme ve paylaşma pencereleri; reklamlar bu adreslere doğrudan gitmez. */
const TRUSTED_WINDOWS = [
  'accounts.google.com', 'appleid.apple.com', 'login.microsoftonline.com', 'login.live.com', 'www.facebook.com', 'm.facebook.com',
  'twitter.com', 'x.com', 'discord.com', 'github.com', 'id.twitch.tv', 'steamcommunity.com', 'oauth.vk.com', 'oauth.telegram.org',
  't.me', 'web.whatsapp.com', 'api.whatsapp.com', 'wa.me', 'www.linkedin.com', 'www.reddit.com', 'www.pinterest.com',
  'www.paypal.com', 'checkout.stripe.com', 'www.youtube.com', 'www.imdb.com',
];

const TEXT = {
  en: { one: 'Pop-up blocked', many: '# pop-ups blocked', open: 'Open' },
  tr: { one: 'Açılır pencere engellendi', many: '# açılır pencere engellendi', open: 'Aç' },
};

function inPage(o, loadEngine) {
  const W = window;
  const D = document;
  const apply = Reflect.apply;
  const un = Function.prototype.bind.bind(Function.prototype.call);
  const getAttr = un(Element.prototype.getAttribute);
  const setAttr = un(Element.prototype.setAttribute);
  const removeAttr = un(Element.prototype.removeAttribute);
  const box = un(Element.prototype.getBoundingClientRect);
  const listen = un(EventTarget.prototype.addEventListener);
  const pathOf = un(Event.prototype.composedPath);
  const styleOf = W.getComputedStyle.bind(W);
  const later = W.setTimeout.bind(W);
  const every = W.setInterval.bind(W);
  const cancel = W.clearTimeout.bind(W);
  const clock = performance.now.bind(performance);
  const request = W.fetch.bind(W);
  const beacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
  const { stringify } = JSON;
  const Address = W.URL;
  const Wrapper = W.Proxy;
  const Sheet = W.CSSStyleSheet;
  const describe = Object.getOwnPropertyDescriptor;
  const define = Object.defineProperty;
  const base = `${location.origin}/${o.token}/`;

  const attempt = (work) => { try { return work(); } catch { return undefined; } };
  const within = (host, list) => list.some((name) => host === name || host.endsWith(`.${name}`));
  const parse = (text) => { try { return new Address(text, D.baseURI); } catch { return null; } };
  const isWeb = (url) => url.protocol === 'https:' || url.protocol === 'http:';

  const send = (name, body, last) => {
    const text = stringify({ p: o.pageId, ...body });
    if (last && beacon) { beacon(base + name, text); return null; }
    return request(base + name, { method: 'POST', body: text, credentials: 'omit', cache: 'no-store', keepalive: text.length < 2000 })
      .then((answer) => (answer.status === 200 ? answer.json() : null))
      .catch(() => null);
  };

  // ---- yaşam belirtisi
  attempt(() => {
    const live = (s) => send('alive', { s }, s === 'bye');
    live('hello');
    every(() => live('beat'), 25000);
    listen(D, 'visibilitychange', () => { if (D.visibilityState === 'visible') live('beat'); });
    listen(W, 'pageshow', (event) => { if (event.persisted) live('hello'); });
    listen(W, 'pagehide', () => live('bye'));
  });

  // ---- tek zamanlayıcı: her iş, yeniden çağrılmak istediği süreyi döndürür
  const jobs = [];
  let timer = 0;
  let due = Infinity;
  const wake = (ms) => {
    const at = clock() + ms;
    if (at > due - 4) return;
    cancel(timer);
    due = at;
    timer = later(run, ms);
  };
  function run() {
    due = Infinity;
    for (const job of jobs) {
      const wait = attempt(job);
      if (wait !== undefined) wake(Math.max(0, wait));
    }
  }

  const loading = () => D.readyState === 'loading';
  const dirty = { rules: true, frames: true, scroll: true };
  const touch = () => { dirty.rules = true; dirty.frames = true; dirty.scroll = true; };

  // ---- sonradan gelen adlar
  const seen = new Set();
  const names = { c: [], i: [], h: [] };
  const frames = new Set();
  const born = new WeakMap();
  const visited = new WeakSet();
  let waiting = 0;

  const note = (kind, value) => {
    if (!value || value.length > 300 || seen.size >= 20000 || seen.has(kind + value)) return;
    seen.add(kind + value);
    names[kind].push(value);
    waiting += 1;
  };
  const hrefOf = (link) => {
    const { href } = link;
    if (typeof href === 'string') return href;
    const url = href && href.baseVal ? parse(href.baseVal) : null;
    return url ? url.href : '';
  };
  const look = (element) => {
    const list = getAttr(element, 'class');
    if (list) for (const name of list.split(/\s+/)) note('c', name);
    note('i', getAttr(element, 'id'));
    const tag = element.localName;
    if (tag === 'iframe') { frames.add(element); dirty.frames = true; reach(element); }
    if (tag !== 'a' && tag !== 'area') return;
    if (!born.has(element)) born.set(element, clock());
    const url = parse(hrefOf(element));
    if (url && isWeb(url) && !within(url.hostname, o.ownHosts)) note('h', url.href);
  };

  const roots = [];
  let first = 0;
  let walker = null;
  jobs.push(() => {
    const end = clock() + 6;
    for (let count = 0; ; count += 1) {
      if (count % 64 === 63 && clock() > end) return 0;
      if (!walker) {
        while (first < roots.length && visited.has(roots[first])) first += 1;
        if (first >= roots.length) { roots.length = 0; first = 0; return undefined; }
        walker = D.createTreeWalker(roots[first], 1);
        first += 1;
      }
      const element = walker.currentNode;
      if (!visited.has(element)) { visited.add(element); attempt(() => look(element)); }
      if (!walker.nextNode()) walker = null;
    }
  });

  let styles = [];
  const attach = () => {
    for (const sheet of styles) {
      if (sheet instanceof Sheet) {
        if (!D.adoptedStyleSheets.includes(sheet)) D.adoptedStyleSheets = [...D.adoptedStyleSheets, sheet];
      } else if (!sheet.isConnected) (D.head || D.documentElement).append(sheet);
    }
  };
  const addStyle = (css) => {
    if (!css) return;
    let sheet;
    try {
      sheet = new Sheet();
      sheet.replaceSync(css);
      if (!D.adoptedStyleSheets) throw 0;
    } catch {
      sheet = D.createElement('style');
      sheet.nonce = o.nonce;
      sheet.textContent = css;
    }
    styles = [...styles, sheet];
    attach();
    dirty.scroll = true;
  };

  let asking = false;
  let asked = -Infinity;
  if (o.lateCss) {
    jobs.push(() => {
      if (!waiting || asking) return undefined;
      const wait = asked + (seen.size < 60 ? 25 : loading() ? 100 : 400) - clock();
      if (wait > 0) return wait;
      const body = { c: names.c.splice(0, 1200), i: names.i.splice(0, 500), h: names.h.splice(0, 300) };
      waiting = names.c.length + names.i.length + names.h.length;
      asking = true;
      asked = clock();
      send('css', body).then((answer) => {
        asking = false;
        if (answer) { attempt(() => addStyle(answer.css)); addRules(answer.ext); }
        if (waiting) wake(0);
      });
      return undefined;
    });
  }

  // ---- metne ve konuma bakan kurallar
  const rules = [];
  const marked = new Map();
  let engine = null;
  let nextRules = 0;
  const addRules = (list) => {
    if (!loadEngine || !list || !list.length) return;
    for (const rule of list) if (rules.length < 400) rules.push(rule);
    dirty.rules = true;
    wake(0);
  };
  const applyRule = (rule) => {
    const found = engine.querySelectorAll(D.documentElement, rule.ast);
    if (rule.attribute) {
      const before = marked.get(rule.attribute) || [];
      marked.set(rule.attribute, found);
      for (const element of before) if (!found.includes(element)) removeAttr(element, rule.attribute);
      for (const element of found) setAttr(element, rule.attribute, '');
    } else if (rule.directive && !rule.remove) {
      for (const element of found) engine.handlePseudoDirective(element, rule.directive);
    } else {
      for (const element of found) element.remove();
    }
    if (found.length) dirty.scroll = true;
  };
  jobs.push(() => {
    if (!rules.length || !dirty.rules || loading()) return undefined;
    const wait = nextRules - clock();
    if (wait > 0) return wait;
    dirty.rules = false;
    engine = engine || loadEngine();
    const start = clock();
    for (let i = rules.length - 1; i >= 0; i -= 1) {
      try { applyRule(rules[i]); } catch { rules.splice(i, 1); }
    }
    // Ağır sayfada seyrekleşir: sürenin en çok yirmide biri buraya gider.
    nextRules = clock() + Math.min(10000, Math.max(500, (clock() - start) * 20));
    return undefined;
  });

  // ---- gömülü sayfalar
  const told = new Set();
  const reloaded = new WeakSet();
  let nextFrames = 0;
  let retries = 0;
  jobs.push(() => {
    if (!dirty.frames || !frames.size) return undefined;
    const wait = nextFrames - clock();
    if (wait > 0) return wait;
    dirty.frames = false;
    nextFrames = clock() + 300;
    const list = [];
    let small = false;
    for (const frame of frames) {
      if (!frame.isConnected) { frames.delete(frame); visited.delete(frame); continue; }
      const url = parse(getAttr(frame, 'src') || 'about:blank');
      if (!url || !isWeb(url) || within(url.hostname, o.ownHosts) || told.has(url.hostname)) continue;
      const area = box(frame);
      if (area.width < 120 || area.height < 80) { small = true; continue; }
      told.add(url.hostname);
      list.push({ h: url.hostname, w: Math.round(area.width), y: Math.round(area.height) });
    }
    if (list.length) {
      send('frames', { f: list }).then((answer) => {
        if (!answer || !answer.reload) return;
        for (const frame of frames) {
          const url = parse(getAttr(frame, 'src') || '');
          if (!url || !isWeb(url) || reloaded.has(frame) || !answer.reload.includes(url.hostname)) continue;
          reloaded.add(frame);
          setAttr(frame, 'src', getAttr(frame, 'src'));
        }
      });
    }
    if (small && retries < 8) { retries += 1; dirty.frames = true; return 1500; }
    return undefined;
  });

  // ---- kaydırma kilidi
  let nextScroll = 0;
  if (o.unlockScroll && !o.isFrame) {
    jobs.push(() => {
      if (!dirty.scroll || loading() || !D.body) return undefined;
      const wait = nextScroll - clock();
      if (wait > 0) return wait;
      dirty.scroll = false;
      nextScroll = clock() + 700;

      const root = D.documentElement;
      const { body } = D;
      const [a, b] = [styleOf(root), styleOf(body)];
      const fixed = b.position === 'fixed';
      if (!fixed && !/hidden|clip/.test(`${a.overflowY} ${b.overflowY}`)) return undefined;
      if (Math.max(root.scrollHeight, body.scrollHeight) < W.innerHeight * 1.15) return undefined;

      // Sayfanın kendi açtığı, görünür bir pencere varsa kilit ona aittir.
      let cover = null;
      for (let n = D.elementFromPoint(W.innerWidth / 2, W.innerHeight / 2); n && n !== body && n !== root; n = n.parentElement) {
        if (/fixed|absolute/.test(styleOf(n).position)) cover = n;
      }
      if (cover) {
        const area = box(cover);
        const large = area.width * area.height > W.innerWidth * W.innerHeight * 0.85;
        const empty = !(cover.innerText || '').trim()
          && ![...cover.querySelectorAll('img,svg,video,canvas,iframe,input,button')].some((item) => box(item).width > 8);
        if (!large || !empty || styleOf(cover).position !== 'fixed') return undefined;
        cover.style.setProperty('display', 'none', 'important');
      }
      root.style.setProperty('overflow', 'auto', 'important');
      body.style.setProperty('overflow', 'visible', 'important');
      if (fixed) body.style.setProperty('position', 'static', 'important');
      return undefined;
    });
  }

  // ---- engellenen pencere bildirimi
  let box1 = null;
  let count = 0;
  let hideTimer = 0;
  let lastRefused = null;
  const build = () => {
    const host = D.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;display:block!important';
    const root = host.attachShadow({ mode: 'closed' });
    const dark = attempt(() => W.matchMedia('(prefers-color-scheme: dark)').matches);
    const [ground, ink, soft, edge] = dark ? ['#2c3c43', '#d7e2e2', '#a8b9bd', '#7e959b'] : ['#f1f6f4', '#243b43', '#4b6067', '#6e858a'];
    const part = (tag, css, parent) => {
      const element = D.createElement(tag);
      element.style.cssText = css;
      parent.append(element);
      return element;
    };
    const card = part('div', `box-sizing:border-box;max-width:320px;display:flex;align-items:center;gap:12px;padding:10px 10px 10px 16px;border-radius:14px;background:${ground};color:${ink};box-shadow:0 0 0 1px ${edge}66,0 6px 20px rgba(8,24,28,.22);font:14px/1.35 "Segoe UI",system-ui,sans-serif`, root);
    const text = part('div', 'min-width:0;flex:1', card);
    const title = part('div', 'font-weight:600', text);
    const detail = part('div', `color:${soft};font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`, text);
    const button = part('button', `all:unset;box-sizing:border-box;cursor:pointer;padding:8px 14px;border-radius:9px;border:1px solid ${edge};color:${ink};font:600 14px/1.2 "Segoe UI",system-ui,sans-serif`, card);
    button.textContent = o.text.open;
    listen(button, 'click', (event) => {
      event.stopImmediatePropagation();
      if (!event.isTrusted || !lastRefused) return;
      apply(realOpen, W, [lastRefused.href, '_blank', 'noopener']);
      host.remove();
    });
    return { host, title, detail };
  };
  const notify = (url) => {
    if (W.innerWidth < 300 || W.innerHeight < 150 || !D.documentElement) return;
    box1 = box1 || build();
    count = box1.host.isConnected ? count + 1 : 1;
    lastRefused = url;
    box1.title.textContent = count === 1 ? o.text.one : o.text.many.replace('#', count);
    box1.detail.textContent = url.hostname;
    D.documentElement.append(box1.host);
    cancel(hideTimer);
    hideTimer = later(() => box1.host.remove(), 6000);
  };

  // ---- açılır pencereler
  const realOpen = W.open;
  let suspect = -Infinity;
  let refused = 0;
  let down = { link: null, href: '', time: -Infinity };
  let click = { target: null, link: null, time: -Infinity };

  const friendly = (url) => {
    if (url.protocol === 'javascript:' || url.protocol === 'data:') return false;
    return !isWeb(url) || within(url.hostname, o.ownHosts) || within(url.hostname, o.allowed);
  };
  const refuse = (url) => {
    suspect = clock();
    if (!url || !isWeb(url)) return;
    refused += 1;
    if (refused <= 200) send('popup', { h: url.hostname });
    attempt(() => notify(url));
  };
  const isNew = (target, w) => {
    const name = target === null || target === undefined ? '' : String(target);
    if (/^(?:|_self|_top|_parent)$/i.test(name)) return false;
    return name.toLowerCase() === '_blank' || !attempt(() => w.document.querySelector(`iframe[name="${CSS.escape(name)}"]`));
  };
  const bare = (url) => url.href.split('#')[0];

  // Sayfaya verilen, hiçbir şey açmayan pencere. Adresi sonradan yazılırsa karar o zaman verilir.
  const decoy = (w, name, features, decided) => {
    let real = null;
    let closed = false;
    let paper = null;
    const nothing = () => undefined;
    const go = (address) => {
      if (decided || real) return;
      decided = true;
      const url = parse(String(address));
      if (url && friendly(url) && bare(url) !== bare(location)) real = apply(realOpen, W, [url.href, name, features]);
      else refuse(url);
    };
    const write = (...parts) => {
      const html = parts.join('');
      if (!real && !decided && clock() - click.time < 1000 && !/<script|<iframe|http-equiv|location|<meta/i.test(html)) {
        decided = true;
        real = apply(realOpen, W, ['', name, features]);
      }
      if (real) attempt(() => real.document.write(html));
    };
    const place = new Wrapper({}, {
      get: (_, key) => {
        if (typeof key === 'symbol') return undefined;
        return { assign: go, replace: go, reload: nothing, href: 'about:blank', toString: () => 'about:blank' }[key] ?? '';
      },
      set: (_, key, value) => { if (key === 'href') go(value); return true; },
    });
    const sheet = () => {
      paper = paper || D.implementation.createHTMLDocument('');
      const own = { write, writeln: write, open: () => sheet(), close: nothing, location: place, defaultView: self };
      return new Wrapper(paper, {
        get: (target, key) => {
          if (Object.hasOwn(own, key)) return own[key];
          const value = target[key];
          return typeof value === 'function' ? value.bind(target) : value;
        },
        set: (target, key, value) => { if (key === 'location') go(value); else target[key] = value; return true; },
      });
    };
    const values = { innerWidth: 1024, innerHeight: 768, outerWidth: 1040, outerHeight: 860, length: 0, name: name || '', opener: w };
    const self = new Wrapper({}, {
      get: (target, key) => {
        if (real) { const value = real[key]; return typeof value === 'function' ? value.bind(real) : value; }
        if (key === 'closed') return closed;
        if (key === 'location') return place;
        if (key === 'document') return sheet();
        if (key === 'close') return () => { closed = true; };
        if (key === 'window' || key === 'self' || key === 'top' || key === 'parent' || key === 'frames') return self;
        if (key in target) return target[key];
        if (Object.hasOwn(values, key)) return values[key];
        return typeof W[key] === 'function' ? nothing : undefined;
      },
      set: (target, key, value) => {
        if (real) real[key] = value;
        else if (key === 'location') go(value);
        else target[key] = value;
        return true;
      },
    });
    return self;
  };

  const openWindow = (native, self, args, w) => {
    const [address, name, features] = args;
    if (name !== undefined && name !== '' && !isNew(name, w)) return apply(native, self, args);
    const text = address === undefined || address === null ? '' : String(address);
    if (!text || /^about:blank/i.test(text)) return decoy(w, name, features, false);
    const url = parse(text);
    if (url && bare(url) === bare(location) && !(click.link && bare(parse(hrefOf(click.link)) || url) === bare(url))) {
      suspect = clock();
      return decoy(w, name, features, true);
    }
    if (url && friendly(url)) return apply(native, self, args);
    refuse(url);
    return decoy(w, name, features, true);
  };

  const linkIn = (event) => {
    for (const node of pathOf(event)) {
      if (node.nodeType === 1 && (node.localName === 'a' || node.localName === 'area') && hrefOf(node)) return node;
    }
    return null;
  };
  const hasContent = (element) => Boolean(element.textContent.trim())
    || [...element.querySelectorAll('img,svg,picture,video,canvas')].some((item) => box(item).width > 8);
  const visible = (element) => {
    let opacity = 1;
    for (let n = element, i = 0; n && n.nodeType === 1 && i < 6; n = n.parentElement, i += 1) opacity *= Number(styleOf(n).opacity);
    return opacity >= 0.1;
  };
  // Görünmeyen ya da pencereyi örten bağlantı: kullanıcı ona değil, altındakine basmak istedi.
  const disguised = (link, event) => {
    if (!visible(link)) return true;
    const areas = [box(link), event.target.nodeType === 1 ? box(event.target) : box(link)];
    const share = Math.max(...areas.map((r) => (Math.min(r.right, W.innerWidth) - Math.max(r.left, 0)) * (Math.min(r.bottom, W.innerHeight) - Math.max(r.top, 0))))
      / (W.innerWidth * W.innerHeight);
    if (share > 0.5 && !hasContent(link)) return true;
    const age = clock() - (born.get(link) ?? clock());
    return (born.get(link) ?? Infinity) >= down.time || (age < 700 && !hasContent(link));
  };
  const near = (link) => {
    if (clock() - click.time > 1000 || !click.target || !visible(link) || !box(link).width) return false;
    for (let n = click.target, i = 0; n && n !== D.body && n !== D.documentElement && i < 4; n = n.parentElement, i += 1) {
      if (n.contains(link)) return true;
    }
    return link.contains(click.target);
  };

  const onDown = (event) => {
    if (!event.isTrusted) return;
    const link = linkIn(event);
    down = { link, href: link ? getAttr(link, 'href') : '', time: clock() };
  };
  const onClick = (event) => {
    const link = linkIn(event);
    if (event.isTrusted) click = { target: event.target.nodeType === 1 ? event.target : null, link, time: clock() };
    if (!link || link.hasAttribute('download')) return;
    const url = parse(hrefOf(link));
    if (!url || friendly(url)) return;
    const w = link.ownerDocument.defaultView || W;
    const target = getAttr(link, 'target') ?? attempt(() => getAttr(link.ownerDocument.querySelector('base[target]'), 'target'));
    const fresh = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || isNew(target, w);

    if (!event.isTrusted) {
      if (!fresh || near(link)) return;
    } else if (down.link === link && down.href !== getAttr(link, 'href')) {
      // Basıldığı anda adresi değiştirilen bağlantı eski hâline döner.
      setAttr(link, 'href', down.href);
    } else if (disguised(link, event)) {
      link.style.setProperty('pointer-events', 'none', 'important');
      if (event.target.nodeType === 1) event.target.style.setProperty('pointer-events', 'none', 'important');
    } else return;

    event.preventDefault();
    event.stopImmediatePropagation();
    refuse(url);
  };
  const looseLink = (element) => {
    if (!element || element.isConnected || element.localName !== 'a' || element.hasAttribute('download')) return null;
    const url = parse(hrefOf(element));
    return url && !friendly(url) && isNew(getAttr(element, 'target'), W) ? url : null;
  };
  const foreignForm = (form) => {
    if (!isNew(getAttr(form, 'target'), W) || (click.target && form.contains(click.target) && clock() - click.time < 1500)) return null;
    const url = parse(getAttr(form, 'action') || '');
    return url && !friendly(url) ? url : null;
  };

  const guarded = new WeakSet();
  const put = (object, key, handler) => attempt(() => {
    const slot = describe(object, key);
    if (slot.value) slot.value = new Wrapper(slot.value, handler);
    else slot.get = new Wrapper(slot.get, handler);
    define(object, key, slot);
  });
  const guard = (w) => {
    if (guarded.has(w.document)) return;
    guarded.add(w.document);
    put(w, 'open', { apply: (native, self, args) => openWindow(native, self, args, w) });
    put(w.HTMLElement.prototype, 'click', {
      apply: (native, self, args) => {
        const url = attempt(() => looseLink(self));
        return url ? refuse(url) : apply(native, self, args);
      },
    });
    put(w.EventTarget.prototype, 'dispatchEvent', {
      apply: (native, self, args) => {
        const url = args[0] && args[0].type === 'click' ? attempt(() => looseLink(self)) : null;
        if (!url) return apply(native, self, args);
        refuse(url);
        return false;
      },
    });
    for (const name of ['submit', 'requestSubmit']) {
      put(w.HTMLFormElement.prototype, name, {
        apply: (native, self, args) => {
          const url = attempt(() => foreignForm(self));
          return url ? refuse(url) : apply(native, self, args);
        },
      });
    }
    // Boş bir çerçeve açıp oradaki temiz window.open'ı kullanmak isteyen sayfalar için.
    put(w.HTMLIFrameElement.prototype, 'contentWindow', { apply: (native, self, args) => { reach(self); return apply(native, self, args); } });
    put(w.HTMLIFrameElement.prototype, 'contentDocument', { apply: (native, self, args) => { reach(self); return apply(native, self, args); } });
    listen(w, 'pointerdown', onDown, true);
    listen(w, 'click', onClick, true);
    listen(w, 'auxclick', onClick, true);
  };
  const windowOf = describe(HTMLIFrameElement.prototype, 'contentWindow').get;
  function reach(frame) {
    if (!o.blockPopups) return;
    attempt(() => {
      const w = apply(windowOf, frame, []);
      if (w && w.document && /^about:/.test(w.location.href)) guard(w);
    });
  }

  if (o.blockPopups) {
    attempt(() => guard(W));
    // Pencereyi kendine açıp eski sekmeyi reklama gönderen sayfalar.
    attempt(() => listen(W.navigation, 'navigate', (event) => {
      if (event.userInitiated || event.hashChange || !event.cancelable || clock() - suspect > 3000) return;
      const url = parse(event.destination.url);
      if (!url || friendly(url)) return;
      event.preventDefault();
      refuse(url);
    }));
  }

  // ---- bildirim isteği
  if (o.denyNotifications) {
    attempt(() => {
      if (W.Notification.permission === 'granted') return;
      put(W.Notification, 'permission', { apply: () => 'denied' });
      put(W.Notification, 'requestPermission', {
        apply: (native, self, [callback]) => {
          if (typeof callback === 'function') later(() => callback('denied'), 0);
          return Promise.resolve('denied');
        },
      });
      put(W.Permissions.prototype, 'query', {
        apply: (native, self, args) => apply(native, self, args).then((status) => {
          if (!args[0] || !/^(?:notifications|push)$/.test(args[0].name)) return status;
          return new Wrapper(status, {
            get: (target, key) => {
              if (key === 'state') return 'denied';
              const value = target[key];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }),
      });
      put(W.PushManager.prototype, 'subscribe', {
        apply: () => Promise.reject(new DOMException('Registration failed - permission denied', 'NotAllowedError')),
      });
    });
  }

  // ---- izleme
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') attempt(() => look(record.target));
      else for (const node of record.addedNodes) if (node.nodeType === 1 && !visited.has(node)) roots.push(node);
    }
    touch();
    if (styles.length) attempt(attach);
    wake(loading() ? 10 : 30);
  });
  observer.observe(D, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id', 'href', 'src'] });
  if (D.documentElement) roots.push(D.documentElement);
  addRules(o.extended);
  listen(D, 'DOMContentLoaded', () => { touch(); wake(0); });
  listen(W, 'load', () => { touch(); wake(300); });
  wake(0);
}

// ------------------------------------------------------------------ hazırlık

const ascii = (text) => text.replace(/[^\x00-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Yorum satırlarını ve girintiyi atar; satır düzeni kalır. */
const compact = (source) => source
  .replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, '')
  .split('\n').map((line) => line.trim())
  .filter((line) => line && !line.startsWith('//'))
  .join('\n');

const PAGE_SOURCE = ascii(compact(inPage.toString()));

/**
 * Metne ve konuma bakan kuralları çalıştıran kitaplık parçası. Kuralların
 * çözümlenmiş hâli bizden gittiği için yalnızca değerlendirme kısmı gerekir.
 */
let engineSource;
function engine() {
  if (engineSource !== undefined) return engineSource;
  engineSource = '';
  try {
    const main = require.resolve('@ghostery/adblocker-extended-selectors');
    const { EXTENDED_PSEUDO_CLASSES } = require('@ghostery/adblocker-extended-selectors');
    const source = fs.readFileSync(path.join(path.dirname(main), 'eval.js'), 'utf8');
    const link = /^const extended_js_1 = require\("\.\/extended\.js"\);$/m;
    if (!link.test(source)) throw new Error('unexpected library layout');
    const body = compact(source.replace(link, `const extended_js_1={EXTENDED_PSEUDO_CLASSES:new Set(${JSON.stringify([...EXTENDED_PSEUDO_CLASSES])})};`));
    engineSource = `function(){/* @ghostery/adblocker-extended-selectors, MPL-2.0 */const exports={};\n${ascii(body)}\nreturn exports}`;
  } catch (err) {
    require('../core/logger').warn('page', `Extended rules unavailable: ${err.message}`);
  }
  return engineSource;
}

/**
 * @param {object} options  sunucunun verdiği sayfa bilgileri
 * @returns {string} yalnızca ASCII, `<script>` içine olduğu gibi konabilen kaynak
 */
function build(options) {
  const { allowedPopupHosts = [], lang, name, ...rest } = options;
  const data = { ...rest, allowed: [...TRUSTED_WINDOWS, ...allowedPopupHosts], text: TEXT[lang] || TEXT.en };
  const json = ascii(JSON.stringify(data)).replace(/</g, '\\u003c');
  const needsEngine = data.extended?.length || data.lateCss;
  return `(${PAGE_SOURCE})(${json},${(needsEngine && engine()) || 'null'});`;
}

module.exports = { build };
module.exports.__test = { PAGE_SOURCE, engine, TRUSTED_WINDOWS };
