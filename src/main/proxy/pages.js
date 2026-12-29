'use strict';

const { NAME } = require('../core/product');
const { current, say } = require('../core/language');

/**
 * Site yerine tarayıcıda gösterilen sayfalar. Kendi içinde bütündür, dışarıdan
 * hiçbir şey yüklemez; renkleri ve işareti arayüzle aynıdır (style.css).
 */

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:light dark;--deep:#F1F6F4;--ink:#243B43;--ink-2:#4B6067;--edge:#6E858A;--act:#14626C;--on-act:#F1F6F4;--key:#E3EEEF;--care:#88335E;--mark:#608387}
@media(prefers-color-scheme:dark){:root{--deep:#2C3C43;--ink:#D7E2E2;--ink-2:#A8B9BD;--edge:#7E959B;--act:#6DB2B6;--on-act:#101B1D;--key:#384A51;--care:#ECA6C4;--mark:#83A2A6}}
body{margin:0;min-height:100vh;display:grid;place-content:center;background:var(--deep);color:var(--ink);font:17px/1.6 "Segoe UI",system-ui,sans-serif}
main{max-width:34rem;padding:32px 24px}svg{display:block;width:48px;height:48px}
h1{margin:20px 0 10px;font-size:28px;line-height:1.25;font-weight:600;text-wrap:balance}p{margin:0;text-wrap:pretty}
nav{display:flex;flex-wrap:wrap;gap:10px;margin-top:28px}
a{padding:8px 18px;border-radius:10px;background:var(--key);box-shadow:inset 0 0 0 1px var(--edge);color:inherit;font-weight:600;text-decoration:none}
a:first-child{background:var(--act);color:var(--on-act);box-shadow:none}a:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
small{display:block;margin-top:32px;font-size:14px;color:var(--ink-2)}`;

/** Logonun yatay hâli: girilmez işareti. */
const SIGN = 'M0 -60A60 60 0 0 1 0 60A60 60 0 0 1 0 -60ZM-33 -13A4 4 0 0 0 -37 -9V9A4 4 0 0 0 -33 13H33A4 4 0 0 0 37 9V-9A4 4 0 0 0 33 -13Z';

function page({ title, detail, code = '', actions = [], script = '', color = 'mark' }) {
  return Buffer.from(`<!doctype html><html lang="${current()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escape(title)}</title><style>${STYLE}</style>
<main><svg viewBox="-60 -60 120 120" aria-hidden="true"><path fill-rule="evenodd" fill="var(--${color})" d="${SIGN}"/></svg>
<h1>${escape(title)}</h1><p>${escape(detail)}</p>${actions.length ? `<nav>${actions.map(({ label, href }) => `<a href="${escape(href)}">${escape(label)}</a>`).join('')}</nav>` : ''}
<small>${escape(NAME)}${code ? `, ${escape(code)}` : ''}</small></main>${script ? `<script>${script}</script>` : ''}</html>`);
}

function failed({ title, detail, code, url }) {
  return page({ title, detail, code, color: 'care', actions: [{ label: say('Try again', 'Yeniden dene'), href: url }] });
}

/** Reklam adresine giden pencere: açılır pencereyse kapanır, değilse geri döner. */
function popup({ host, openUrl }) {
  return page({
    title: say('Pop-up stopped', 'Açılır pencere durduruldu'),
    detail: say(
      `The page you were on tried to send you to ${host}. That address is on an advertising list.`,
      `Açık olan sayfa sizi ${host} adresine göndermek istedi. Bu adres reklam listesinde.`,
    ),
    actions: [
      { label: say('Go back', 'Geri dön'), href: 'javascript:history.length>1?history.back():window.close()' },
      { label: say('Open anyway', 'Yine de aç'), href: openUrl },
    ],
    script: 'if(history.length<2)window.close()',
  });
}

function denied({ reason }) {
  return page({
    title: say('This address is closed right now', 'Bu adres şu an kapalı'),
    detail: say(`One of your own time rules is active. ${reason}`, `Kendi koyduğunuz bir zaman kuralı geçerli. ${reason}`),
  });
}

module.exports = { failed, popup, denied };
