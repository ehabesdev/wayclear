'use strict';

const outbound = require('../proxy/outbound');
const { say } = require('../core/language');

const MAX_REDIRECTS = 5;

/**
 * Metin indirir (filtre listeleri, site denetimi). Bağlantı uygulamanın kendi
 * yolundan geçer; engelli bir adresteki liste de böylece indirilebilir.
 *
 * @returns {Promise<{ status: 200|304, text: string, etag: string|null, finalUrl: string }>}
 */
async function fetchText(url, { timeoutMs = 45_000, maxBytes = 24 * 1024 * 1024, etag, headers = {} } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const answer = await outbound.request({
      url: current,
      headers: { accept: '*/*', ...(etag ? { 'if-none-match': etag } : {}), ...headers },
      timeoutMs,
      signal,
    });
    const { status } = answer;

    if (status >= 300 && status < 400 && status !== 304 && answer.headers.location) {
      answer.body.destroy();
      current = new URL(answer.headers.location, current).href;
      continue;
    }
    if (status === 304) {
      answer.body.destroy();
      return { status, text: '', etag: etag || null, finalUrl: current };
    }
    if (status !== 200) {
      answer.body.destroy();
      throw Object.assign(new Error(`${new URL(current).hostname}: HTTP ${status}`), { status });
    }
    return { status, text: await read(answer.body, maxBytes), etag: answer.headers.etag || null, finalUrl: current };
  }
  throw new Error(say(`${new URL(url).hostname} redirects too often`, `${new URL(url).hostname} çok fazla yönlendiriyor`));
}

async function read(body, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(say('file too large', 'dosya çok büyük'));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = { fetchText };
