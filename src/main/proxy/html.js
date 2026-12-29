'use strict';

/**
 * Süzülen belgelerin gövdesi akış hâlinde işlenir: betik `<head>`in en başına
 * yerleştirilir, engellenecek reklam etiketleri tarayıcıya ulaşmadan
 * etkisizleştirilir. Sayfanın tamamı beklenmez, ilk içerik hemen gider.
 *
 * Metin latin1 olarak okunup öyle yazılır. Her bayt aynen korunur; sayfanın
 * karakter kodlaması ne olursa olsun Türkçe harfler bozulmaz.
 */

/** Yerleştirme noktası için ilk bayttan sonra en çok bu kadar beklenir. */
const HEAD_WAIT_MS = 400;
const HEAD_LIMIT = 256 * 1024;
/** Yarım kalmış bir etiket bundan uzunsa etiket sayılmaz. */
const TAG_LIMIT = 64 * 1024;

const SOURCE_TAGS = /<(script|iframe|frame|img|embed|source)(?=[\s/>])/gi;
const TYPES = {
  script: 'script', iframe: 'sub_frame', frame: 'sub_frame', img: 'image', embed: 'object', source: 'media',
};

/**
 * @param {Readable} body  açılmış yanıt gövdesi
 * @param {object}   options
 * @param {string}   options.head  `<head>`e konacak metin (yalnızca ASCII)
 * @param {string}   options.pageUrl
 * @param {Array}    [options.selectors]  kitaplığın HTML süzgeç kuralları
 * @param {(url: string, type: string) => boolean} options.isBlocked
 * @param {(host: string) => void} options.onFrame  gömülü sayfa görüldü
 */
async function* rewrite(body, { head, pageUrl, selectors = [], isBlocked, onFrame }) {
  const cleaner = selectors.length ? createCleaner(selectors) : null;
  const tags = createTagFilter({ pageUrl, isBlocked, onFrame });
  const chunks = body[Symbol.asyncIterator]();

  let text = '';
  let placed = false;
  let firstAt = 0;
  let pending = chunks.next();

  const place = (final) => {
    const at = insertionPoint(text, final || text.length > HEAD_LIMIT);
    if (at === -1) return false;
    placed = true;
    text = `${text.slice(0, at)}${head}${tags.write(clean(text.slice(at)))}`;
    return true;
  };
  const clean = (part) => (cleaner ? cleaner.write(part) : part);

  try {
    for (;;) {
      const step = placed || !firstAt
        ? await pending
        : await Promise.race([pending, after(HEAD_WAIT_MS - (Date.now() - firstAt))]);

      if (step === undefined) {        // süre doldu, eldekine yerleştir
        place(true);
      } else if (step.done) {
        if (!placed) place(true);
        text += tags.end(cleaner ? cleaner.flush() : '');
        if (text) yield Buffer.from(text, 'latin1');
        return;
      } else {
        firstAt = firstAt || Date.now();
        pending = chunks.next();
        const part = step.value.toString('latin1');
        if (placed) text += tags.write(clean(part));
        else { text += part; place(false); }
      }
      if (placed && text) {
        yield Buffer.from(text, 'latin1');
        text = '';
      }
    }
  } finally {
    pending.catch(() => {});
    body.destroy?.();
  }
}

function after(ms) {
  return new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });
}

function createCleaner(selectors) {
  const { StreamingHtmlFilter } = require('@ghostery/adblocker');
  return new StreamingHtmlFilter(selectors);
}

/**
 * `<head>` etiketinin hemen ardı; yoksa HTML ayrıştırıcısının başlığı kendiliğinden
 * açacağı yer. Karar için henüz yeterli metin yoksa -1.
 */
function insertionPoint(text, final) {
  let i = 0;
  // UTF-8 bayt sırası işareti
  if (text[0] === '\xef') {
    if (text.length < 3 && !final) return -1;
    if (text.startsWith('\xef\xbb\xbf')) i = 3;
  }

  for (;;) {
    while (i < text.length && ' \t\r\n\f'.includes(text[i])) i += 1;
    const rest = text.length - i;
    if (rest < 6) return final || (rest > 0 && text[i] !== '<') ? i : -1;

    let end;
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      end = close === -1 ? -1 : close + 3;
    } else if (text[i] === '<' && (text[i + 1] === '!' || text[i + 1] === '?')) {
      const close = text.indexOf('>', i);
      end = close === -1 ? -1 : close + 1;
    } else {
      const tag = /^<(html|head)(?=[\s/>])/i.exec(text.slice(i, i + 6));
      if (!tag) return i;
      end = tagEnd(text, i);
      if (end !== -1 && tag[1].toLowerCase() === 'head') return end;
    }
    if (end === -1) return final ? i : -1;
    i = end;
  }
}

/** Etiketin kapandığı yer; tırnak içindeki `>` sayılmaz. Bitmemişse -1. */
function tagEnd(text, start) {
  let quote = '';
  let afterEquals = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '>') {
      return i + 1;
    } else if (afterEquals && (c === '"' || c === '\'')) {
      quote = c;
      afterEquals = false;
    } else if (c === '=') {
      afterEquals = true;
    } else if (!' \t\r\n\f'.includes(c)) {
      afterEquals = false;
    }
  }
  return -1;
}

/**
 * Belgedeki hazır reklam etiketlerini söker. Ağda engellemek yetmez: yalnızca
 * belirli yolu engellenen sunucuların bağlantısı açılmadan geçtiği için o yol
 * ancak burada görülebilir.
 */
function createTagFilter({ pageUrl, isBlocked, onFrame }) {
  let carry = '';

  const process = (input, final) => {
    const text = carry + input;
    carry = '';
    let out = '';
    let last = 0;
    SOURCE_TAGS.lastIndex = 0;

    for (let match = SOURCE_TAGS.exec(text); match; match = SOURCE_TAGS.exec(text)) {
      const start = match.index;
      const end = tagEnd(text, start);
      if (end === -1) {
        if (final || text.length - start > TAG_LIMIT) break;
        carry = text.slice(start);
        return out + text.slice(last, start);
      }
      const tag = text.slice(start, end);
      const replaced = inspect(tag, match[1].toLowerCase());
      if (replaced !== tag) {
        out += text.slice(last, start) + replaced;
        last = end;
      }
      SOURCE_TAGS.lastIndex = end;
    }

    // Etiket adı parçanın sonunda bölünmüş olabilir.
    if (!final) {
      const open = text.lastIndexOf('<');
      if (open >= last && text.length - open < 8 && text.indexOf('>', open) === -1) {
        carry = text.slice(open);
        return out + text.slice(last, open);
      }
    }
    return out + text.slice(last);
  };

  const inspect = (tag, name) => {
    const type = TYPES[name];
    if (type === 'sub_frame') {
      for (const [, address] of tag.matchAll(/[\w-]*src\s*=\s*["']?((?:https?:)?\/\/[^\s"'>]+)/gi)) {
        const url = absolute(address, pageUrl);
        if (url && !isBlocked(url, type)) onFrame(new URL(url).hostname);
      }
    }
    const attribute = /(\s)(src)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))/i.exec(tag);
    if (!attribute) return tag;
    const url = absolute(attribute[4] ?? attribute[5] ?? attribute[6], pageUrl);
    if (!url || !isBlocked(url, type)) return tag;
    const at = attribute.index;
    return `${tag.slice(0, at)} hidden data-blocked-src${attribute[3]}${tag.slice(at + attribute[0].length)}`;
  };

  return {
    write: (input) => process(input, false),
    end: (input) => process(input, true),
  };
}

function absolute(address, base) {
  try {
    const url = new URL(address.trim().replace(/&amp;/gi, '&'), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

/** Belge metninin başına bakıp karakter kodlamasını bulur; bilinmiyorsa null. */
function charsetOf(contentType, start) {
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
  if (declared) return declared[1].toLowerCase();
  if (start[0] === 0xef && start[1] === 0xbb && start[2] === 0xbf) return 'utf-8';
  if ((start[0] === 0xff && start[1] === 0xfe) || (start[0] === 0xfe && start[1] === 0xff)) return 'utf-16';
  const meta = /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i.exec(start.subarray(0, 4096).toString('latin1'));
  return meta ? meta[1].toLowerCase() : null;
}

/** Betik ve stili tek bir metinde toplar. */
function buildHead({ nonce, css, scripts }) {
  const parts = [];
  for (const script of scripts) parts.push(`<script nonce="${nonce}">${script}</script>`);
  if (css) parts.push(`<style nonce="${nonce}">${css}</style>`);
  return parts.join('');
}

// ------------------------------------------------------------- içerik politikası

/**
 * Sitenin içerik güvenlik politikasını (CSP) korur; yalnızca eklenen betik ve
 * stil için tek kullanımlık izin ekler.
 *
 * @param {string} value     başlık değeri (virgülle ayrılmış birden çok politika olabilir)
 * @param {string} endpoint  sayfanın bizimle konuştuğu adres
 */
function relaxPolicy(value, { nonce, endpoint }) {
  return value.split(',').map((policy) => {
    const directives = policy.split(';').map((part) => part.trim()).filter(Boolean)
      .map((part) => {
        const [name, ...sources] = part.split(/\s+/);
        return { name: name.toLowerCase(), sources };
      });
    if (!directives.length) return '';
    const find = (...names) => names.map((name) => directives.find((d) => d.name === name)).find(Boolean);

    const allow = (chain, source, enough) => {
      const found = find(...chain);
      if (!found || enough(found.sources)) return;
      const kept = found.sources.filter((item) => item.toLowerCase() !== '\'none\'');
      // Genel kural değiştirilmez; bu türe özel yeni bir kural açılır.
      if (found.name === 'default-src') directives.push({ name: chain[0], sources: [...kept, source] });
      else found.sources = [...kept, source];
    };

    const inline = (sources) => {
      const list = sources.map((item) => item.toLowerCase());
      return list.includes('\'unsafe-inline\'')
        && !list.some((item) => /^'(?:nonce|sha\d+)-|^'strict-dynamic'$/.test(item));
    };
    const reachable = (sources) => sources.some((item) => ['*', 'https:', '\'self\''].includes(item.toLowerCase()));

    allow(['script-src-elem', 'script-src', 'default-src'], `'nonce-${nonce}'`, inline);
    allow(['style-src-elem', 'style-src', 'default-src'], `'nonce-${nonce}'`, inline);
    allow(['connect-src', 'default-src'], endpoint, reachable);

    return directives.map(({ name, sources }) => [name, ...sources].join(' ')).join('; ');
  }).filter(Boolean).join(', ');
}

module.exports = { rewrite, charsetOf, buildHead, relaxPolicy };
module.exports.__test = { insertionPoint, tagEnd, createTagFilter };
