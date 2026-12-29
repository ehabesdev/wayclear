'use strict';

const moves = require('./moves');
const log = require('../core/logger');
const { current } = require('../core/language');

/**
 * Bir sitenin şu anki durumunu öğrenir ve düz sözlerle anlatır: çalışıyor mu,
 * taşınmış mı, kapalı mı; sorun sitede mi, bağlantıda mı.
 *
 * Gelen sayfalar güvenilmez veridir: boyları sınırlıdır ve düzenli ifadeler
 * yalnızca sınırlı yineleme kullanır.
 */

const SCOPE = 'sites';

/** Bir siteye ayrılan süre; 25 saniyelik üst sınırın biraz altında. */
const TOTAL_MS = 24_500;
/** Cloudflare, arkasındaki sunucunun kapalı olduğunu (522) yaklaşık 19 saniye sonra bildirir. */
const HTTPS_MS = 20_500;
const HTTP_MS = 5_000;
const BODY_MS = 5_000;

const MAX_BODY = 256 * 1024;
const MAX_REDIRECTS = 6;
/** Bundan geç yenilenen sayfa ziyaretçiyi göndermiyor, kendini tazeliyordur. */
const MAX_REFRESH_SECONDS = 60;

/** Yazısı bundan uzun sayfa gerçek içeriktir, bildirim sayılmaz. */
const NOTICE_LENGTH = 3000;
/** Yalnızca yönlendirme taşıyan bir sayfanın en büyük boyu ve yazısı. */
const REDIRECT_SOURCE_LENGTH = 8000;
const REDIRECT_TEXT_LENGTH = 500;

/** Chromium'un adres çubuğundan açılan sayfada gönderdiği başlıklar; tarayıcı kimliğini outbound ekler. */
const PAGE_HEADERS = {
  'upgrade-insecure-requests': '1',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-user': '?1',
  'sec-fetch-dest': 'document',
  'accept-language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
};

/** Site yanıt vermiştir; başka bir adresini denemek gerekmez. */
const ANSWERED = new Set(['ok', 'moved', 'country', 'robot-check']);

const ERROR_STATES = {
  ENOTFOUND: 'no-site',
  ECONNREFUSED: 'down',
  ECONNRESET: 'cut',
  CERT: 'bad-certificate',
};

/** Karşıda şifreli bağlantıyı dinleyen olmadığını gösteren hatalar. */
const NO_HTTPS = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EPROTO']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Genel ağdaki sıradan bir ad. Site bizi yerel ağdaki bir aygıta istek göndermeye zorlayamaz. */
const PUBLIC_NAME = /^[a-z0-9._-]{1,250}\.[a-z][a-z0-9-]*\.?$/;
const IP_LITERAL = /^(?:[\d.]+|\[.*\])$/;

// *_TEXT kalıpları fold() çıktısında (küçük harf, aksansız), *_SOURCE kalıpları sayfa kaynağında aranır.
const COUNTRY_TEXT = /\byour (?:country|region|location|area|jurisdiction)\b|\bcountry or region\b|\bgeo-?(?:block|restrict)|\bgeographic|\b(?:in|from) turkey\b|\bulkeniz|\bbolgeniz|\bbulundugunuz (?:ulke|bolge|konum)|\bturkiye.{0,60}(?:erisim|kapali|engel)/;
const PROVIDER_TEXT = /\berisim[a-z]{0,6} engellen|\biletisim kurumu.{0,200}karar|communication technologies authority/;
const SUSPENDED_TEXT = /\baccount (?:has been |is )?suspended|\b(?:hesap|hesabi|hosting|site|sitesi) askiya alin/;
const PARKED_TEXT = new RegExp([
  /\b(?:domain|website|web page)(?: name)?(?: \S{1,80}\.\S{2,40})? (?:is|may be|has been) (?:available |listed )?(?:for sale|parked)/,
  /[a-z0-9]\.[a-z]{2,20} (?:is|may be) for sale/,
  /\bbuy this domain|\bdomain (?:name )?(?:has )?expired/,
  /\b(?:alan adi|domain|web ?site(?:si)?)(?: \S{1,80}\.\S{2,40}(?: tarafindan)?)? (?:satilik|park edil)/,
  /\bsatilik (?:alan adi|domain)/,
].map((part) => part.source).join('|'));
const PARKED_SOURCE = /[/.](?:sedoparking|sedo|dan|afternic|hugedomains|bodis)\.com\b|parkingcrew\.net|parkingpage\.namecheap\.com|data-adblockkey|parking-lander|["']\/lander["']/;
const CHALLENGE_SOURCE = /just a moment|checking your browser|ddos-guard|cf[-_]chl|cf-browser-verification|captcha|you are (?:a )?human|(?:not|are you) a robot|robot olmad|insan oldu/;

const BLOCKS = /<!--|<(script|style|noscript|template|title)\b[^<>]*>/g;
const META_REFRESH = /<meta\b(?=[^<>]{0,500}\bhttp-equiv\s*=\s*["']?refresh\b)[^<>]{0,500}?\bcontent\s*=\s*(?:"([^"<>]{1,2000})"|'([^'<>]{1,2000})'|([^"'<>\s]{1,2000}))/i;
const REFRESH_VALUE = /^\s*(\d{1,6})[\d.]*[;,\s]+(?:url\s*=\s*)?["']?([^"'\s;,][^"'\s]*)/i;
/** location = "…", location.href = "…", location.replace("…"); yalnızca tam adresler. */
const SCRIPT_REDIRECT = /\blocation(?:(?:\.href)?\s*=|\.(?:replace|assign)\()\s*["'`]((?:https?:)?(?:\\?\/){2}[^"'`\s]{1,2000})["'`]/i;
/** Bunları taşıyan sayfa yönlendirme değildir: çerçeve içeriği yerinde gösterir, düğme tıklama bekler. */
const INTERACTIVE = /<(?:i?frame|form|button|input)|\bonclick\b/i;

/**
 * @param {object}   site  `store.sites` girdisi
 * @param {object}   deps
 * @param {Function} deps.request  `proxy/outbound.request`
 * @param {Function} [deps.now]
 * @returns {Promise<{ siteId: string, host: string, state: string, at: number, ms: number,
 *   status: number|null, finalHost: string, movedTo: string|null, similar: boolean, code: string|null }>}
 *   `host` denetlenen adres, `finalHost` varılan ana makine, `movedTo` takma ad
 *   olarak eklenebilecek kayıtlı alan adı
 */
async function check(site, { request, now = Date.now }) {
  const started = now();
  const own = [site.host, ...(site.aliases || [])];
  const trip = {
    request,
    own: new Set(own.map((host) => moves.registrable(host))),
    deadline: performance.now() + TOTAL_MS,
  };

  // Son eklenen takma ad sitenin bugünkü adresidir; o tutmazsa ilk adrese dönülür.
  let found = null;
  for (const host of new Set([own.at(-1), site.host])) {
    const next = { host, ...(await visit(host, trip)) };
    if (!found || ANSWERED.has(next.state)) found = next;
    if (ANSWERED.has(found.state)) break;
  }

  const { host, state, status, finalHost, code } = found;
  const at = now();
  const moved = state === 'moved';
  log.info(SCOPE, `${host}: ${state}`, { status, code, finalHost });
  return {
    siteId: site.id,
    host,
    state,
    at,
    ms: at - started,
    status,
    finalHost,
    movedTo: moved ? moves.registrable(finalHost) : null,
    similar: moved && own.some((known) => moves.similarName(known, finalHost)),
    code,
  };
}

/** Bazı siteler yalnızca www adıyla yayındadır. */
async function visit(host, trip) {
  const bare = await follow(host, trip);
  const absent = bare.finalHost === host && (bare.code === 'ENOTFOUND' || bare.code === 'ECONNREFUSED');
  if (!absent) return bare;
  const www = await follow(`www.${host}`, trip);
  return www.status === null ? bare : www;
}

/**
 * Adresi açar ve yönlendirmeleri izler; `status` null ise hiç yanıt gelmemiştir.
 * @returns {Promise<{ state: string, code: string|null, status: number|null, finalHost: string }>}
 */
async function follow(host, trip) {
  let url = new URL(`https://${host}/`);
  let plain = false;      // şifresiz istek yapıldı mı
  let upgraded = false;   // site şifresiz adres verdi, şifreliyi biz seçtik

  // Tarayıcı gibi: şifreli açılmayan adres bir kez şifresiz denenir, o da tutmazsa ilk hata geçerlidir.
  const open = () => ask(url, trip).catch((err) => {
    if (plain || !(upgraded || NO_HTTPS.has(err.code))) throw err;
    plain = true;
    url.protocol = 'http:';
    return ask(url, trip).catch(() => { throw err; });
  });

  for (let hops = 0; ; hops += 1) {
    let answer;
    try {
      answer = await open();
    } catch (err) {
      const code = err.code || 'UNKNOWN';
      log.debug(SCOPE, `${url.hostname} did not open: ${err.detail || err.message}`);
      return { state: ERROR_STATES[code] || 'unreachable', code, status: null, finalHost: url.hostname };
    }

    const finalHost = url.hostname;
    const { status, page } = answer;
    const next = hops < MAX_REDIRECTS ? nextAddress(url, answer) : null;

    // Şifresiz yanıtı yolda başkası yazabilir; engel bildirimi ve IP adresine yönlendirme sağlayıcıdandır.
    if (plain && (PROVIDER_TEXT.test(page.notice) || (next && IP_LITERAL.test(next.hostname)))) {
      return { state: 'cut', code: 'block-page', status, finalHost: host };
    }

    const moved = !trip.own.has(moves.registrable(finalHost));
    const verdict = judge(answer, finalHost, moved);
    if (verdict) return { ...verdict, status, finalHost };
    if (!next || !PUBLIC_NAME.test(next.hostname)) {
      return { state: moved ? 'moved' : 'ok', code: null, status, finalHost };
    }

    // Başka bir ada verilen şifresiz adres önce şifreli denenir: şifresiz istek sağlayıcının engeline takılabilir.
    upgraded = next.protocol === 'http:' && !plain && !next.port && next.hostname !== finalHost;
    if (upgraded) next.protocol = 'https:';
    else if (next.protocol === 'http:') plain = true;
    url = next;
  }
}

/** Yanıtın kendisinden belli olan durum; sıradan bir sayfa ya da yönlendirme için null. */
function judge({ status, headers, page }, host, moved) {
  if (moved && moves.isParking(host)) return { state: 'no-site', code: 'parked' };
  if (status === 451 || (status === 403 && COUNTRY_TEXT.test(page.notice))) return { state: 'country', code: null };

  const challenge = headers['cf-mitigated'] === 'challenge'
    || ((status === 403 || status === 503) && CHALLENGE_SOURCE.test(page.source));
  if (challenge) return { state: moved ? 'moved' : 'robot-check', code: null };

  if (status >= 500) return { state: 'down', code: null };
  if (PARKED_TEXT.test(page.notice) || (page.short && PARKED_SOURCE.test(page.source))) {
    return { state: 'no-site', code: 'parked' };
  }
  if (SUSPENDED_TEXT.test(page.notice)) return { state: 'down', code: 'suspended' };
  return null;
}

/** Yanıtın ziyaretçiyi gönderdiği adres; yoksa ya da aynı sayfaysa null. */
function nextAddress(url, { status, headers, page }) {
  let target = null;
  if (REDIRECTS.has(status)) target = headers.location;
  else if (status < 400) target = pageTarget(headers, page);
  if (!target) return null;

  try {
    const next = new URL(target, url);
    next.hash = '';
    next.username = '';
    next.password = '';
    return /^https?:$/.test(next.protocol) && next.href !== url.href ? next : null;
  } catch {
    return null;
  }
}

/** Sayfanın içindeki yönlendirme: süreli yenileme ya da başka içeriği olmayan sayfadaki betik. */
function pageTarget(headers, { markup, script, text }) {
  const tag = META_REFRESH.exec(markup);
  const refresh = REFRESH_VALUE.exec(headers.refresh || (tag && (tag[1] || tag[2] || tag[3])) || '');
  if (refresh && Number(refresh[1]) <= MAX_REFRESH_SECONDS) return refresh[2].replaceAll('&amp;', '&');

  const empty = markup.length + script.length <= REDIRECT_SOURCE_LENGTH
    && text.length <= REDIRECT_TEXT_LENGTH && !INTERACTIVE.test(markup);
  const found = empty ? SCRIPT_REDIRECT.exec(script) : null;
  return found ? found[1].replaceAll('\\/', '/') : null;
}

const timeLeft = (trip) => Math.max(0, trip.deadline - performance.now());

async function ask(url, trip) {
  const limit = url.protocol === 'https:' ? HTTPS_MS : HTTP_MS;
  const { status, headers = {}, body } = await send(trip.request, url, Math.min(limit, timeLeft(trip)));
  const type = headers['content-type'] || '';

  let html = '';
  if (REDIRECTS.has(status) || (type && !/html/i.test(type))) discard(body);
  else html = await read(body, type, Math.min(BODY_MS, timeLeft(trip)));
  return { status, headers, page: dissect(html) };
}

/** Yanıt başlığını en çok `ms` bekler; `request` süreye uymasa da sonuç döner. */
function send(request, url, ms) {
  return new Promise((resolve, reject) => {
    const expire = () => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    if (!ms) { expire(); return; }

    let late = false;
    const timer = setTimeout(() => { late = true; expire(); }, ms);
    request({ method: 'GET', url: url.href, headers: { ...PAGE_HEADERS }, timeoutMs: Math.ceil(ms) }).then(
      (response) => {
        clearTimeout(timer);
        if (late) discard(response.body);
        else resolve(response);
      },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/** Gövdenin en çok MAX_BODY baytını okur ve akışı kapatır. */
async function read(body, type, ms) {
  const chunks = [];
  let size = 0;
  const timer = setTimeout(discard, ms, body);
  try {
    for await (const chunk of body) {
      chunks.push(Buffer.from(chunk));
      size += chunk.length;
      if (size >= MAX_BODY) break;
    }
  } catch { /* yarıda kesilen sayfanın gelen kısmı yeterlidir */ }
  clearTimeout(timer);
  discard(body);

  const bytes = Buffer.concat(chunks).subarray(0, MAX_BODY);
  // Eski Türkçe sayfalar UTF-8 değildir; karakter kümesi başlıkta ya da ilk satırlarda yazar.
  const charset = /charset\s*=\s*["']?([\w-]{1,40})/i.exec(`${type} ${bytes.toString('latin1', 0, 1024)}`);
  try {
    return new TextDecoder(charset ? charset[1] : 'utf-8').decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

/** Okunmayan gövde kapatılmazsa bağlantı açık kalır. */
function discard(body) {
  body?.on('error', () => {});
  body?.destroy();
}

/**
 * Sayfayı parçalarına ayırır. Yorum ve noscript içeriği atılır, tarayıcı onları
 * çalıştırmaz. Kapanışlar indexOf ile aranır; kapanmamış etiketlerle dolu bir
 * sayfa böylece işlemi uzatamaz.
 */
function dissect(html) {
  // Yalnızca ASCII harfler küçültülür: "İ" küçülünce uzar ve konumlar kayar.
  const source = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let markup = '';
  let script = '';
  let title = '';
  let at = 0;

  for (const open of source.matchAll(BLOCKS)) {
    if (open.index < at) continue;
    markup += html.slice(at, open.index);

    const name = open[1];
    const from = open.index + open[0].length;
    const close = source.indexOf(name ? `</${name}` : '-->', from);
    const inner = html.slice(from, close === -1 ? html.length : close);
    if (name === 'script') script += `${inner}\n`;
    if (name === 'title' && !title) title = fold(inner.slice(0, 300));

    const end = close === -1 ? -1 : source.indexOf('>', close);
    at = end === -1 ? html.length : end + 1;
  }
  markup += html.slice(at);

  const text = `${title} ${fold(markup.replace(/<[^<>]*>/g, ' '))}`.trim();
  const short = text.length < NOTICE_LENGTH;
  return { source, markup, script, text, short, notice: short ? text : title };
}

/** Karşılaştırmaya uygun yazı: küçük harf, aksansız, tek boşluklu. */
function fold(text) {
  return text
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&([a-z])(?:uml|cedil|circ|acute|grave);/gi, '$1')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ı/g, 'i')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Durum → [başlık, sorun kimde, açıklama]. {from} denetlenen, {to} varılan adres. */
const TEXTS = {
  en: {
    ok: ['The site is working', 'Nothing is wrong with the site or your connection.', '{to} is responding.'],
    'error-page': [
      'The site is responding',
      'Your connection is fine.',
      '{to} is responding, but its home page currently shows an error ({status}). If the page opens normally in your browser, you can ignore this.',
    ],
    moved: [
      'The site has moved to a new address',
      'Your connection is fine; the site has changed its address.',
      '{from} now opens {to}. For ad blocking to keep working there, the new address has to be on your list too.',
    ],
    elsewhere: [
      'The address now leads somewhere else',
      'Your connection is fine; the change is on the side of the site.',
      '{from} now opens {to}. It is not certain that this is the same site, so please add the new address to your list only if you recognise it.',
    ],
    down: [
      'The site is down right now',
      'The problem is with the site, not with your connection.',
      '{to} cannot show its pages at the moment. There is nothing you need to do; please try again later.',
    ],
    country: [
      'The site is closed to visitors from your country',
      'The problem is with the site, not with your connection.',
      '{to} does not accept visitors from the country you are in. You can only see it through a connection that leaves from another country.',
    ],
    'robot-check': [
      'The site wants to check that you are not a robot',
      'Nothing is wrong with the site or your connection.',
      '{to} asks you to show that you are human before it opens. Just open the site in your browser and complete that step.',
    ],
    'no-site': [
      'There is no site at this address',
      'The problem is with the site, not with your connection.',
      'No active site was found under the name {to}; it may have closed or changed its address. If other sites do not open either, please check your internet connection.',
    ],
    parked: [
      'The site has left this address',
      'The problem is with the site, not with your connection.',
      '{from} shows a sales or advertising page instead of the site. The site has most likely moved to another address.',
    ],
    cut: [
      'The connection is cut on the way',
      'The problem is most likely with the connection, not with the site.',
      'The connection to {to} is cut off halfway. In most cases this is a block by your internet provider. Please try again in a few minutes.',
    ],
    'bad-certificate': [
      'The identity of the site could not be verified',
      'The problem is most likely with the site, not with your connection.',
      'The security certificate of {to} is not valid; it may have expired or belong to another site. Please do not enter passwords or card details there until this is fixed.',
    ],
    unreachable: [
      'The site cannot be reached',
      'It is not certain whether the problem is with the site or with your connection.',
      '{to} is not responding. If other sites open, the problem is with the site. If none of them open, please check your internet connection.',
    ],
    via: '{from} sends you on to {to}.',
  },

  tr: {
    ok: ['Site çalışıyor', 'Sitede de bağlantınızda da sorun yok.', '{to} adresi yanıt veriyor.'],
    'error-page': [
      'Site yanıt veriyor',
      'Bağlantınızda sorun yok.',
      '{to} adresi yanıt veriyor, ama ana sayfası şu anda bir hata gösteriyor ({status}). Sayfa tarayıcınızda düzgün açılıyorsa bunu önemsemeyin.',
    ],
    moved: [
      'Site yeni bir adrese taşınmış',
      'Bağlantınızda sorun yok, site adresini değiştirmiş.',
      '{from} adresi artık {to} adresini açıyor. Reklam engellemenin orada da çalışması için yeni adresin listenizde olması gerekir.',
    ],
    elsewhere: [
      'Adres başka bir yere gidiyor',
      'Bağlantınızda sorun yok, değişiklik sitede.',
      '{from} adresi artık {to} adresini açıyor. Bunun aynı site olup olmadığı belli değil; yeni adresi yalnızca tanıyorsanız listenize ekleyin.',
    ],
    down: [
      'Site şu anda kapalı',
      'Sorun sitede, bağlantınızda değil.',
      '{to} adresi şu anda sayfalarını gösteremiyor. Yapmanız gereken bir şey yok; daha sonra yeniden deneyin.',
    ],
    country: [
      'Site ülkenizden girişe kapalı',
      'Sorun sitede, bağlantınızda değil.',
      '{to} adresi bulunduğunuz ülkeden gelen ziyaretçileri kabul etmiyor. Siteyi ancak başka bir ülkeden çıkan bir bağlantıyla görebilirsiniz.',
    ],
    'robot-check': [
      'Site robot olmadığınızı doğrulamak istiyor',
      'Sitede de bağlantınızda da sorun yok.',
      '{to} adresi açılmadan önce insan olduğunuzu göstermenizi istiyor. Siteyi tarayıcınızda açıp bu adımı tamamlamanız yeterli.',
    ],
    'no-site': [
      'Bu adreste site yok',
      'Sorun sitede, bağlantınızda değil.',
      '{to} adında yayında olan bir site bulunamadı; site kapanmış ya da adresini değiştirmiş olabilir. Başka siteler de açılmıyorsa internet bağlantınızı kontrol edin.',
    ],
    parked: [
      'Site bu adresten ayrılmış',
      'Sorun sitede, bağlantınızda değil.',
      '{from} adresinde site yerine bir satış ya da reklam sayfası duruyor. Site büyük olasılıkla başka bir adrese geçmiştir.',
    ],
    cut: [
      'Bağlantı yolda kesiliyor',
      'Sorun büyük olasılıkla sitede değil, bağlantıda.',
      '{to} adresine giden bağlantı yarı yolda kesiliyor. Bunun nedeni çoğunlukla internet sağlayıcınızın engelidir. Birkaç dakika sonra yeniden deneyin.',
    ],
    'bad-certificate': [
      'Sitenin kimliği doğrulanamadı',
      'Sorun büyük olasılıkla sitede, bağlantınızda değil.',
      '{to} adresinin güvenlik belgesi geçersiz; süresi dolmuş ya da başka bir siteye ait olabilir. Bu düzelene kadar siteye parola ya da kart bilgisi yazmayın.',
    ],
    unreachable: [
      'Siteye ulaşılamıyor',
      'Sorunun sitede mi bağlantıda mı olduğu kesin değil.',
      '{to} adresi yanıt vermiyor. Başka siteler açılıyorsa sorun sitededir. Hiçbiri açılmıyorsa internet bağlantınızı kontrol edin.',
    ],
    via: '{from} adresi sizi {to} adresine yönlendiriyor.',
  },
};

/**
 * Durumun düz sözlerle anlatımı; yalnızca `host` ve `state` taşıyan bir sonuç da yeterlidir.
 * @returns {{ title: string, detail: string }}  düz metin, HTML değil
 */
function text(result) {
  const words = TEXTS[current()];
  const { host, finalHost, state, status, similar, code } = result;
  const from = shortHost(host);
  const to = shortHost(finalHost || host);

  let key = state;
  if (code === 'parked') key = 'parked';
  else if (state === 'moved' && !similar) key = 'elsewhere';
  else if (state === 'ok' && status >= 400) key = 'error-page';

  const [title, blame, body] = words[key] || words.unreachable;
  const elsewhere = state !== 'moved' && key !== 'parked' && !moves.sameSite(from, to);
  const values = { from, to, status };
  const detail = [blame, elsewhere && words.via, body].filter(Boolean).join(' ')
    .replace(/\{(from|to|status)\}/g, (_match, name) => values[name]);
  return { title, detail };
}

function shortHost(host) {
  return String(host || '').replace(/^www\./, '');
}

let book = null;

/** Sonuçlar yan dosyada durur; Electron dışında yalnızca bellekte. */
function records() {
  if (!book) {
    try {
      require('../core/paths').root();
      const { SideStore } = require('../core/sidestore');
      book = new SideStore('sites', { results: {} });
    } catch {
      const data = { results: {} };
      book = { get: () => data, touch: () => {} };
    }
  }
  const data = book.get();
  data.results ??= {};
  return data.results;
}

/** Yalnızca özet saklanır: durum, süre ve ana makine adları; yol içeren adres yoktur. */
function remember({ siteId, host, state, at, ms, status, finalHost, movedTo, similar, code }) {
  records()[siteId] = { host, state, at, ms, status, finalHost, movedTo, similar, code };
  book.touch();
}

function last(siteId) {
  const saved = records()[siteId];
  return saved ? { siteId, ...saved } : null;
}

/** @returns {Object<string, object>} site kimliği → son sonuç */
function lastAll() {
  return Object.fromEntries(Object.keys(records()).map((siteId) => [siteId, last(siteId)]));
}

function forget(siteId) {
  delete records()[siteId];
  book.touch();
}

module.exports = { check, text, remember, last, lastAll, forget };
