'use strict';

const { getDomain } = require('tldts-experimental');

/**
 * Engel aşma yöntemleri.
 *
 * Her yöntem, TLS ClientHello'yu telde ayrı gidecek parçalara çeviren saf bir
 * fonksiyondur; soketle ilgisi yoktur. Hangisinin işe yaradığı ağa göre değişir,
 * bu yüzden bağlantı kesildiğinde sıradaki denenir (bkz. `dial.js`).
 *
 * İki aile var. TCP parçasına bölmek, yalnızca ilk pakete bakan sistemlerde
 * yeter. Türk Telekom, Vodafone ve Turkcell ev internetinde parçalar
 * birleştirilip okunur; orada el sıkışması iki TLS kaydına, sınır sunucu adının
 * ortasına gelecek biçimde bölünür.
 *
 * Uygulanamayanlar: düşük TTL'li sahte paket, ters sıralı segment, dizi numarası
 * oynatma, TCP acil baytı. Ham soket ya da sürücü ister; Node bunları vermez.
 */

const RECORD_HEADER_SIZE = 5;

/** Tampon bir TLS el sıkışma kaydı gibi mi başlıyor? */
function looksLikeClientHello(chunk) {
  return Buffer.isBuffer(chunk)
    && chunk.length > RECORD_HEADER_SIZE
    && chunk[0] === 0x16
    && chunk[1] === 0x03;
}

/**
 * ClientHello içindeki sunucu adının (SNI) bayt aralığını bulur.
 *
 * Kayıt başlığından bölmek, TCP parçalarını birleştirip kayıt gövdesini bir
 * bütün olarak inceleyen sistemlerde işe yaramaz. Adın ortasından bölmek o
 * durumda tek pratik seçenektir.
 *
 * @returns {{start: number, end: number}|null}
 */
function sniRange(chunk) {
  if (!looksLikeClientHello(chunk)) return null;

  let p = RECORD_HEADER_SIZE;
  const end = chunk.length;

  if (p + 4 > end || chunk[p] !== 0x01) return null;   // handshake type: ClientHello
  p += 4;                                              // tür (1) + uzunluk (3)
  p += 2;                                              // istemci sürümü
  p += 32;                                             // rastgele
  if (p >= end) return null;

  p += 1 + chunk[p];                                   // oturum kimliği
  if (p + 2 > end) return null;

  p += 2 + chunk.readUInt16BE(p);                      // şifre takımları
  if (p >= end) return null;

  p += 1 + chunk[p];                                   // sıkıştırma yöntemleri
  if (p + 2 > end) return null;

  const extensionsEnd = Math.min(p + 2 + chunk.readUInt16BE(p), end);
  p += 2;

  while (p + 4 <= extensionsEnd) {
    const type = chunk.readUInt16BE(p);
    const length = chunk.readUInt16BE(p + 2);
    const body = p + 4;
    if (body + length > extensionsEnd) return null;

    if (type === 0x0000) {                             // server_name
      // liste uzunluğu (2) + ad türü (1) + ad uzunluğu (2)
      if (body + 5 > extensionsEnd) return null;
      const nameLength = chunk.readUInt16BE(body + 3);
      const start = body + 5;
      if (start + nameLength > extensionsEnd) return null;
      return { start, end: start + nameLength };
    }

    p = body + length;
  }

  return null;
}

/** İletideki sunucu adı; ad yoksa ''. */
function serverName(chunk) {
  const range = sniRange(chunk);
  return range ? chunk.toString('latin1', range.start, range.end).toLowerCase() : '';
}

/**
 * El sıkışma iletisinin tamamı için kaç bayt gerektiğini söyler.
 *
 * Güncel tarayıcıların ClientHello'su tek TCP parçasına sığmıyor. Yarım iletiyi
 * bölmek, adın ikinci parçada açıkta kalması demektir; önce tamamı beklenir.
 *
 * @returns {number} iletinin bittiği bayt; başlık henüz gelmediyse `Infinity`,
 *   bu bir TLS el sıkışması değilse 0
 */
function helloLength(chunk) {
  if (!chunk.length) return Infinity;
  if (chunk[0] !== 0x16) return 0;
  if (chunk.length < RECORD_HEADER_SIZE) return Infinity;
  if (chunk[1] !== 0x03) return 0;

  let offset = 0;
  let body = 0;
  let needed = Infinity;

  // İleti birden çok kayda yayılmış olabilir.
  while (offset + RECORD_HEADER_SIZE <= chunk.length) {
    if (chunk[offset] !== 0x16) return offset;
    const length = chunk.readUInt16BE(offset + 3);
    if (body === 0 && offset + RECORD_HEADER_SIZE + 4 <= chunk.length) {
      if (chunk[offset + 5] !== 0x01) return 0;
      needed = 4 + chunk.readUIntBE(offset + 6, 3);
    }
    body += length;
    offset += RECORD_HEADER_SIZE + length;
    if (body >= needed) return offset;
  }
  return Infinity;
}

/** Kesim yeri: adın asıl bölümünün ortası (disc|ord.com, www.rob|lox.com). */
function cutInName(chunk) {
  const range = sniRange(chunk);
  if (!range) return 0;
  const name = chunk.toString('latin1', range.start, range.end);
  const domain = getDomain(name) || name;
  const main = domain.split('.')[0];
  return range.start + name.length - domain.length + Math.ceil(main.length / 2);
}

/**
 * El sıkışma iletisini iki TLS kaydına ayırır; her parça kendi 5 baytlık
 * başlığını alır. Sunucu parçaları birleştirir (RFC 8446, bölüm 5.1).
 */
function splitRecord(chunk) {
  const end = RECORD_HEADER_SIZE + chunk.readUInt16BE(3);
  if (end > chunk.length) return null;
  const cut = cutInName(chunk) || Math.floor((RECORD_HEADER_SIZE + end) / 2);
  if (cut <= RECORD_HEADER_SIZE || cut >= end) return null;

  const record = (body) => Buffer.concat([
    Buffer.from([chunk[0], chunk[1], chunk[2], body.length >> 8, body.length & 255]),
    body,
  ]);

  return [
    record(chunk.subarray(RECORD_HEADER_SIZE, cut)),
    Buffer.concat([record(chunk.subarray(cut, end)), chunk.subarray(end)]),
  ];
}

/** Verilen kesme noktalarından böler; sınır dışı ve tekrar eden noktalar elenir. */
function sliceAt(chunk, points) {
  const cuts = [...new Set(points)]
    .filter((n) => Number.isInteger(n) && n > 0 && n < chunk.length)
    .sort((a, b) => a - b);

  if (!cuts.length) return [chunk];

  const parts = [];
  let previous = 0;
  for (const cut of cuts) {
    parts.push(chunk.subarray(previous, cut));
    previous = cut;
  }
  parts.push(chunk.subarray(previous));
  return parts;
}

const afterHeader = (chunk) => sliceAt(chunk, [RECORD_HEADER_SIZE]);

/**
 * Deneme sırasıyla. `delayMs`: parçaların arası; `records`: TLS kaydını böler,
 * bunu anlamayan sunucu uyarı döner.
 *
 * `header` baştadır: iletinin kendisine dokunmaz ve ilk pakette ileti hiç yoktur.
 * `records` ile ilk pakette iletinin başı görülür; bunu tanıyan bazı süzgeçler
 * bağlantıyı el sıkışmadan sonra saniyelerce bekletiyor (2026'da ölçüldü).
 */
const STRATEGIES = [
  {
    id: 'header',             // kayıt başlığından sonra TCP kesimi
    delayMs: 40,
    split: afterHeader,
  },
  {
    id: 'records',            // iki kayıt, iki paket
    records: true,
    delayMs: 5,
    split: (chunk) => splitRecord(chunk) || afterHeader(chunk),
  },
  {
    id: 'records-pieces',     // iki kayıt, ayrıca TCP kesimi
    records: true,
    delayMs: 40,
    split: (chunk) => {
      const records = splitRecord(chunk);
      return records ? [...afterHeader(records[0]), records[1]] : afterHeader(chunk);
    },
  },
  {
    id: 'first-byte',         // ilk bayt tek başına
    delayMs: 40,
    split: (chunk) => sliceAt(chunk, [1]),
  },
  {
    id: 'records-together',   // iki kayıt, tek paket
    records: true,
    split: (chunk) => [Buffer.concat(splitRecord(chunk) || [chunk])],
  },
  {
    id: 'none',               // olduğu gibi
    split: (chunk) => [chunk],
  },
];

const BY_ID = Object.fromEntries(STRATEGIES.map((s) => [s.id, s]));
const DEFAULT_ORDER = STRATEGIES.map((s) => s.id);

function get(id) {
  return BY_ID[id] || null;
}

/** Bir yöntemi uygular; tanınmayan kimlikte ileti olduğu gibi gider. */
function apply(id, chunk) {
  const strategy = BY_ID[id];
  if (!strategy || !looksLikeClientHello(chunk)) return { parts: [chunk], delayMs: 0 };
  return { parts: strategy.split(chunk), delayMs: strategy.delayMs || 0 };
}

module.exports = {
  DEFAULT_ORDER,
  get,
  apply,
  helloLength,
  serverName,
};
