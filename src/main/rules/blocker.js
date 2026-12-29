'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { domainToASCII } = require('node:url');
const { EventEmitter } = require('node:events');
const {
  ENGINE_VERSION, FilterType, FiltersEngine, Request,
  detectFilterType, evaluatePreprocessor, parseFilter, parseFilters,
} = require('@ghostery/adblocker');

const log = require('../core/logger');
const presets = require('./presets');

/** Listelerin hazırlanışı değişince artırılır; diskteki derleme yenilenir. */
const FORMAT = 1;

const LINES_PER_STEP = 5000;
const SELECTORS_PER_RULE = 150;
const MAX_NAMES = 5000;
const MAX_NAME_LENGTH = 200;
const MAX_HREF_LENGTH = 500;
const MAX_URL_LENGTH = 8192;
const MAX_CACHED_HOSTS = 2000;

const CONFIG = {
  enableCompression: false,
  enableHtmlFiltering: true,
  loadExtendedSelectors: true,
  // Birleştirilen kurallar artık $badfilter ile kapatılamaz.
  enableOptimizations: false,
};

/** Listelerdeki `!#if` koşullarından burada doğru sayılanlar; ötekiler yanlıştır. */
const CONDITIONS = new Map([['ext_ublock', true], ['env_chromium', true]]);

/** Sayfa içeriğini değiştiren kurallar yalnızca bu listelerden kabul edilir. */
const TRUSTED_LISTS = new Set([
  'ublock-filters', 'ublock-badware', 'ublock-privacy', 'ublock-unbreak', 'ublock-quick-fixes',
]);

const TYPES = new Set([
  'main_frame', 'sub_frame', 'script', 'stylesheet', 'image', 'font', 'media', 'object',
  'xmlhttprequest', 'ping', 'websocket', 'csp_report', 'document',
]);
/** Sunucu, bu türlerin hepsinde engelliyse bütünüyle engelli sayılır. */
const HOST_TYPES = ['script', 'sub_frame', 'image', 'xmlhttprequest'];

/** Kitaplığa olduğu gibi verilemeyen satırlar. */
const SPECIAL_LINE = /^@@\*?\$|popup|popunder|[$,](?:to|replace|content)=|\+js\(|#\?#/;
const COSMETIC_MARK = /#[@?]?#/;
const TYPE_OPTION = /^~?(?:all|image|media|object|object-subrequest|other|ping|beacon|script|css|stylesheet|frame|subdocument|xhr|xmlhttprequest|websocket|font|doc|document)$/;
const POPUP_OPTION = /^~?(?:popup|popunder)$/;
const HIDE_OPTION = /^(?:[egs]hide|elemhide|generichide|specifichide)$/;

const HIDING = 'display:none!important';
const PSEUDO_ELEMENT = /::|:(?:before|after|first-line|first-letter)\b/;
/** Stil üzerinden dışarıya istek yaptırabilecek yazımlar. */
const RISKY_STYLE = /\\|\/[/*]|(?:url|src|image|image-set)\(/i;

const NO_COUNTS = {
  network: 0, cosmetic: 0, popupHosts: 0,
  domains: 0, urlPatterns: 0, cosmeticGlobal: 0, cosmeticDomains: 0, exceptions: 0,
};

/**
 * Reklam engelleyici. İki kural takımı vardır: abonelik listelerinden derlenen
 * büyük takım ve her sitenin kendi küçük takımı. Sitenin kuralı da istisnası da
 * listelerden önce gelir. Her takım iki motordan oluşur:
 *   network  istekler, gizleme kuralları ve betikler
 *   popups   yalnızca açılır pencerelere uygulanan kurallar
 */
class Blocker extends EventEmitter {
  constructor() {
    super();
    this.ready = false;
    this._lists = null;
    this._sites = new Map();
    this._hosts = new Map();
    this._hostsLists = null;
  }

  /**
   * Diskteki derlemeyi yükler.
   * @param {string[]} [ids]  verilirse yalnızca bu listelerden derlenmiş olan kabul edilir
   */
  async load(ids) {
    try {
      const { binary, info } = files();
      const saved = JSON.parse(await fs.promises.readFile(info, 'utf8'));
      if (saved.format !== FORMAT || saved.version !== ENGINE_VERSION) return false;
      if (ids && String(ids) !== String(Object.keys(saved.perList))) return false;

      const bytes = await fs.promises.readFile(binary);
      if (this._lists) return true;     // bu arada yeni bir derleme bitti
      this._publish({
        ...saved,
        network: FiltersEngine.deserialize(new Uint8Array(bytes)),
        popups: engineOf(parse(saved.popupLines).networkFilters),
      });
      return true;
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('filter', `Compiled lists could not be read, compiling again: ${err.message}`);
      return false;
    }
  }

  /** Listeleri derler, kullanıma alır ve diske yazar. İçerik değişmediyse bir şey yapmaz. */
  async rebuild({ lists, resources = null }) {
    const stamp = [digest(resources || ''), ...lists.map(({ id, text }) => `${id} ${digest(text)}`)].join('\n');
    let current = this._lists;
    if (current?.stamp !== stamp) {
      current = { stamp, ...await compile(lists, resources) };
      this._publish(current);
      await save(current);
    }
    const { network, cosmetic, popupHosts } = current.counts;
    return { network, cosmetic, popupHosts, perList: current.perList };
  }

  _publish(lists) {
    this._lists = lists;
    this.ready = true;
    this.emit('ready');
  }

  /** Sitenin kendi kurallarını kurar: hazır paketler, engel desenleri, gizleme seçicileri. */
  setSite(site) {
    const { presets: chosen, blockPatterns, hideSelectors } = site.adblock || {};
    const pack = presets.rulesForPresets(chosen);
    const lines = [
      ...[...pack.domains].map((domain) => `||${domain}^`),
      ...[...pack.urlPatterns, ...(blockPatterns || [])].map(blockRule),
      ...[...pack.hideSelectors, ...(hideSelectors || [])].map(hideRule),
    ];
    if (pack.unlockScroll) lines.push('##html, body:style(overflow: auto !important; position: static !important)');

    const { rules, popups } = prepare(lines.join('\n'), true);
    const network = [];
    const cosmetics = [];
    for (const rule of rules) {
      // Kitaplık bazı kuralları alan adı olmadan kabul etmez; bunlar sitenin her sayfasında geçerlidir.
      const everywhere = /^#@?#/.test(rule);
      const filter = parseLine(everywhere ? `${site.host}${rule}` : rule);
      if (!filter) log.warn('filter', `${site.host}: skipped a rule that could not be read: ${rule}`);
      else if (filter.isNetworkFilter()) network.push(filter);
      else cosmetics.push({ filter, everywhere });
    }

    const hosts = [site.host, ...(site.aliases || [])].map((host) => pageOf(`https://${host}/`)).filter(Boolean);
    const domains = new Set(hosts.map(({ hostname, domain }) => domain || hostname));
    this._sites.set(site.id, {
      network: engineOf(network),
      popups: engineOf(parse(popups).networkFilters),
      cosmetics,
      hosts,
      owns: ({ hostname, domain }) => domains.has(domain || hostname),
    });
    this._hosts.clear();
  }

  removeSite(siteId) {
    this._sites.delete(siteId);
    this._hosts.clear();
  }

  /**
   * Tek bir isteğin kararı.
   * @returns {null | { action: 'block'|'redirect', filter: string, redirect?: { contentType: string, body: Buffer } }}
   */
  match({ url, type, pageUrl, siteId }) {
    const { site, lists, source } = this._context({ pageUrl, siteId });
    const request = ask(url, type, source);
    // Kullanıcının listesindeki sitenin kendisi hiçbir kuralla kapatılmaz.
    if (!request || (request.isMainFrame() && site?.owns(request))) return null;

    const own = site ? verdict(site.network, request) : undefined;
    if (own === null) return null;
    const listed = lists?.network.match(request);
    if (!own && !listed?.match) return null;

    const filter = String(own || listed.filter);
    // Zararsız yedek, sayfayı düz engelden daha az bozar.
    const spare = own?.isRedirect()
      ? this._lists?.network.resources.getResource(own.getRedirectResource())
      : listed?.match && listed.redirect;
    return spare ? { action: 'redirect', filter, redirect: toReply(spare) } : { action: 'block', filter };
  }

  /** Bu sayfadan bu sunucuya hiç bağlanılmasın mı? Yalnızca sunucu adı bilinir. */
  matchHost(host, { pageUrl, siteId } = {}) {
    const { site, lists, source } = this._context({ pageUrl, siteId });
    const name = String(host).toLowerCase().replace(/\.$/, '');
    const page = pageOf(source);
    if (!page || !/^[a-z0-9._-]{1,253}$/.test(name)) return false;

    if (this._hostsLists !== lists) {
      this._hosts.clear();
      this._hostsLists = lists;
    }
    const key = `${siteId} ${page.hostname} ${name}`;
    let refused = this._hosts.get(key);
    if (refused === undefined) {
      refused = refusesHost(name, source, site, lists);
      if (this._hosts.size >= MAX_CACHED_HOSTS) this._hosts.clear();
      this._hosts.set(key, refused);
    }
    return refused;
  }

  /** Sayfanın bu adrese yeni pencere açması ya da sekmeyi oraya götürmesi geri çevrilsin mi? */
  matchPopup(url, { pageUrl, siteId } = {}) {
    const { site, lists, source } = this._context({ pageUrl, siteId });
    const target = ask(url, 'document', source);
    if (!target || target.isFirstParty || site?.owns(target)) return false;

    const frame = ask(url, 'sub_frame', source);
    for (const rules of [site, lists]) {
      if (!rules) continue;
      for (const [engine, request] of [[rules.popups, target], [rules.network, target], [rules.network, frame]]) {
        const answer = verdict(engine, request);
        if (answer !== undefined) return answer !== null;
      }
    }
    return false;
  }

  /** Sayfa açılırken gereken her şey: stil, betikler, gelişmiş seçiciler, HTML ve CSP kuralları. */
  pageAssets(options = {}) {
    const page = pageOf(options.url);
    if (!page) return { css: '', scripts: [], extended: [], html: [], csp: null };

    const { site, lists } = this._context(options);
    const filters = this._cosmetics(page, options, true);
    const request = ask(page.url, 'main_frame', page.url);
    const engines = [site, lists].filter(Boolean).map((rules) => rules.network);
    const scripts = filters.filter((filter) => filter.isScriptInject())
      .map((filter) => scriptSource(filter, this._lists?.network.resources));
    const policies = engines.map((engine) => request && engine.getCSPDirectives(request)).filter(Boolean);

    return {
      ...toStyles(filters),
      scripts: [...new Set(scripts.filter(Boolean))],
      html: [
        ...filters.filter((filter) => filter.isHtmlFiltering()).map((filter) => filter.getExtendedSelector()),
        ...engines.flatMap((engine) => (request ? engine.getHtmlFilters(request) : [])),
      ],
      csp: policies.join(', ').replace(/[^\x20-\x7e]/g, '') || null,
    };
  }

  /** Sayfaya sonradan eklenen sınıf, kimlik ve bağlantılara bağlı kurallar. */
  lateAssets(options = {}) {
    const page = pageOf(options.url);
    return page ? toStyles(this._cosmetics(page, options, false)) : { css: '', extended: [] };
  }

  /** Arayüzün gösterdiği sayılar. */
  summary() {
    return { ready: this.ready, ...NO_COUNTS, ...this._lists?.counts };
  }

  /** Sorunun geçtiği sayfa ve onun için geçerli kural takımları. */
  _context({ pageUrl, siteId }) {
    const site = this._sites.get(siteId);
    let enabled = true;
    try {
      enabled = require('../core/store').get().useFilterLists !== false;
    } catch { /* ayar okunamıyorsa listeler açık sayılır */ }
    return { site, lists: enabled ? this._lists : null, source: shorten(pageUrl || site?.hosts[0]?.url) };
  }

  /**
   * Sayfada geçerli gizleme kuralları ve betikler, istisnalar düşülmüş olarak.
   * `whole` kapalıysa yalnızca verilen adlarla bulunan kurallar döner.
   */
  _cosmetics(page, options, whole) {
    const { site, lists } = this._context(options);
    const ancestors = site && !site.owns(page) ? site.hosts : [];
    const own = (site?.cosmetics || [])
      .filter(({ filter, everywhere }) => everywhere || filter.match(page.hostname, page.domain, ancestors))
      .map(({ filter }) => filter);
    const wanted = whole ? own.filter((filter) => !filter.isUnhide()) : [];
    if (!lists) return wanted;

    const { matches, allowGenericHides } = lists.network.matchCosmeticFilters({
      ...page, ...limitNames(options), ancestors, getRulesFromHostname: whole,
    });
    const found = matches.filter(({ filter, exception }) => filter && !exception).map(({ filter }) => filter);
    if (whole && allowGenericHides) {
      lists.base ??= baseRules(lists.network);
      found.push(...lists.base);
    }

    const unhidden = new Set(own.filter((filter) => filter.isUnhide()).map(textOf));
    const request = ask(page.url, 'main_frame', page.url);
    const relaxed = site && request
      ? site.network.hideExceptions.matchAll(request).filter((rule) => rule.isException())
      : [];
    return wanted.concat(found.filter((filter) => {
      if (unhidden.has(textOf(filter))) return false;
      if (filter.isScriptInject()) return !unhidden.has('+js');
      return !relaxed.some((rule) => (filter.isGenericHide() ? rule.isGenericHide() : rule.isSpecificHide()));
    }));
  }
}

function files() {
  const paths = require('../core/paths');
  const dir = paths.ensureDir(path.join(paths.root(), 'filters'));
  return { binary: path.join(dir, 'engine.bin'), info: path.join(dir, 'engine.json') };
}

/** Künye en son yazılır; yarım kalmış bir derleme böylece hiç yüklenmez. */
async function save({ network, stamp, popupLines, perList, counts }) {
  try {
    const { binary, info } = files();
    await fs.promises.rm(info, { force: true });
    await fs.promises.writeFile(binary, network.serialize());
    await fs.promises.writeFile(info, JSON.stringify({
      format: FORMAT, version: ENGINE_VERSION, stamp, popupLines, perList, counts,
    }));
  } catch (err) {
    log.error('filter', `Compiled lists could not be saved: ${err.message}`);
  }
}

function digest(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function pause() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/** Listeleri adım adım derler; aralarda aynı süreçteki bağlantılara sıra verilir. */
async function compile(lists, resources) {
  const network = new FiltersEngine({ config: CONFIG });
  if (resources) {
    try {
      network.updateResources(resources, digest(resources));
    } catch (err) {
      log.warn('filter', `Resource file could not be used: ${err.message}`);
    }
  }
  const guarded = new Set(network.resources.scriptlets
    .filter((scriptlet) => scriptlet.requiresTrust)
    .flatMap(({ name, aliases }) => [name, ...aliases])
    .map((name) => name.replace(/\.js$/, '')));

  const networkFilters = [];
  const cosmeticFilters = [];
  const perList = {};
  let popupLines = [];

  for (const { id, text } of lists) {
    const prepared = prepare(text, TRUSTED_LISTS.has(id), guarded);
    const count = { network: prepared.popups.length, cosmetic: 0 };
    popupLines = popupLines.concat(prepared.popups);
    await pause();

    for (let i = 0; i < prepared.rules.length; i += LINES_PER_STEP) {
      const parsed = parse(prepared.rules.slice(i, i + LINES_PER_STEP));
      networkFilters.push(...parsed.networkFilters);
      cosmeticFilters.push(...parsed.cosmeticFilters);
      count.network += parsed.networkFilters.length;
      count.cosmetic += parsed.cosmeticFilters.length;
      await pause();
    }
    perList[id] = count;
  }

  // Kitaplık her eklemede dizinin tamamını yeniden kurar; o yüzden liste liste eklenmez.
  network.update({ newCosmeticFilters: cosmeticFilters });
  await pause();
  network.update({ newNetworkFilters: networkFilters });
  await pause();

  const popupFilters = parse(popupLines).networkFilters;
  return {
    network,
    popups: engineOf(popupFilters),
    popupLines,
    perList,
    counts: countRules(perList, networkFilters, cosmeticFilters, popupFilters),
  };
}

function countRules(perList, networkFilters, cosmeticFilters, popupFilters) {
  const counts = { ...NO_COUNTS };
  for (const { network, cosmetic } of Object.values(perList)) {
    counts.network += network;
    counts.cosmetic += cosmetic;
  }

  const domains = new Set();
  for (const filter of networkFilters) {
    if (filter.isException()) counts.exceptions += 1;
    else if (isHostRule(filter)) domains.add(filter.getHostname());
    else counts.urlPatterns += 1;
  }
  for (const filter of cosmeticFilters) {
    if (filter.isUnhide()) counts.exceptions += 1;
    else if (filter.isGenericHide()) counts.cosmeticGlobal += 1;
    else counts.cosmeticDomains += 1;
  }
  counts.domains = domains.size;
  counts.popupHosts = new Set(popupFilters
    .filter((filter) => isHostRule(filter) && !filter.isException())
    .map((filter) => filter.getHostname())).size;
  return counts;
}

/**
 * Listeyi kitaplığa uygun hâle getirir: koşulu tutmayan bölümler atılır,
 * kitaplığın tanımadığı ya da yanlış yorumladığı seçenekler burada karşılanır.
 *
 * @param {boolean} trusted  sayfa içeriğini değiştiren kurallar kabul edilsin mi
 * @param {Set<string>} guarded  güvenilmeyen listelere kapalı betikler
 * @returns {{ rules: string[], popups: string[] }}
 */
function prepare(text, trusted, guarded = new Set()) {
  const out = { rules: [], popups: [] };
  const branches = [];

  for (const raw of text.replace(/ \\\r?\n {4}[ \t]*/g, '').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('!')) {
      const [, word, condition] = /^!#(if|else|endif)\b(.*)/.exec(line) || [];
      if (word === 'if') branches.push(evaluatePreprocessor(condition.replace(/\s/g, ''), CONDITIONS));
      else if (word === 'else' && branches.length) branches.push(!branches.pop());
      else if (word === 'endif') branches.pop();
    } else if (line && !branches.includes(false)) {
      if (SPECIAL_LINE.test(line)) adapt(line, trusted, guarded, out);
      else out.rules.push(line);
    }
  }
  return out;
}

function adapt(line, trusted, guarded, out) {
  if (detectFilterType(line) !== FilterType.NETWORK) {
    const script = /#@?#\+js\(([^,)]*)/.exec(line);
    if (!trusted && guarded.has(script?.[1].trim().replace(/\.js$/, ''))) return;
    // Kitaplık bu yazımı tanımaz; anlamı "##" ile aynıdır.
    out.rules.push(line.replace('#?#', '##'));
    return;
  }

  const at = optionsAt(line);
  const pattern = at === -1 ? line : line.slice(0, at);
  let options = at === -1 ? [] : line.slice(at + 1).split(/(?<!\\),/);
  if (!trusted && options.some((option) => /^(?:replace|content)=/.test(option))) return;

  // Kitaplık to= değerlerinden yalnız "~tam.alan.adi" biçimini doğru uygular.
  const to = options.find((option) => option.startsWith('to='));
  if (to) {
    const targets = to.slice(3).split('|');
    const inPattern = /^(?:@@)?\/\^http/.test(pattern)
      && targets.every((name) => name[0] !== '~' && pattern.includes(name.replaceAll('.', '\\.')));
    if (inPattern) options = options.filter((option) => option !== to);
    else if (!targets.every((name) => /^~[^.]+\./.test(name))) return;
  }

  if (options.some((option) => POPUP_OPTION.test(option))) {
    const wanted = options.some((option) => POPUP_OPTION.test(option) && option[0] !== '~');
    options = options.filter((option) => !POPUP_OPTION.test(option));
    if (wanted) {
      out.popups.push(compose(pattern, ['document', ...options.filter((option) => !TYPE_OPTION.test(option))]));
      if (!options.some((option) => TYPE_OPTION.test(option) && option[0] !== '~')) return;
    }
  }

  // Kitaplık gizleme istisnalarında domain= seçeneğini görmez; kural sitelere bölünür.
  const from = options.find((option) => /^(?:domain|from)=/.test(option));
  if (from && /^@@\*?$/.test(pattern) && options.some((option) => HIDE_OPTION.test(option))) {
    const others = options.filter((option) => option !== from);
    for (const host of from.slice(from.indexOf('=') + 1).split('|')) {
      if (/^[^~]/.test(host)) out.rules.push(compose(`@@||${host}^`, others));
    }
    return;
  }
  out.rules.push(compose(pattern, options));
}

/** Seçenekleri başlatan `$` işaretinin yeri; seçenek yoksa -1. */
function optionsAt(line) {
  let at = line.lastIndexOf('$');
  while (at > 0 && line[at - 1] === '\\') at = line.lastIndexOf('$', at - 1);
  return line[at + 1] === '/' ? -1 : at;
}

function compose(pattern, options) {
  return options.length ? `${pattern}$${options.join(',')}` : pattern;
}

/** Kitaplığın hata verdiği bir satır ötekileri düşürmez. */
function parse(lines) {
  try {
    return parseFilters(lines.join('\n'), CONFIG);
  } catch {
    const filters = lines.map(parseLine).filter(Boolean);
    return {
      networkFilters: filters.filter((filter) => filter.isNetworkFilter()),
      cosmeticFilters: filters.filter((filter) => filter.isCosmeticFilter()),
    };
  }
}

function parseLine(line) {
  try { return parseFilter(line); } catch { return null; }
}

function engineOf(networkFilters) {
  return new FiltersEngine({ networkFilters, config: CONFIG });
}

/** Kullanıcının yazdığı engel: hazır kural, alan adı ya da `*` jokerli adres deseni. */
function blockRule(entry) {
  const text = String(entry).trim();
  if (/^(?:\||@@)|\$/.test(text) || COSMETIC_MARK.test(text)) return text;
  if (text.includes('.') && !/[\s/*?#=&:@%]/.test(text)) {
    const host = domainToASCII(text.replace(/^\.+/, ''));
    return host ? `||${host}^` : '';
  }
  // Yıldızlar, iki eğik çizgi arasındaki metnin düzenli ifade sayılmasını da önler.
  const core = text.replace(/^\*+|\*+$/g, '');
  return core ? `*${core}*` : '';
}

/** Kullanıcının yazdığı gizleme: CSS seçicisi ya da hazır kural. */
function hideRule(entry) {
  const text = String(entry).trim();
  return !text || COSMETIC_MARK.test(text) ? text : `##${text}`;
}

function shorten(url) {
  return String(url ?? '').slice(0, MAX_URL_LENGTH);
}

/** Kitaplığın istek nesnesi; süzülemeyecek adreslerde null. */
function ask(url, type, source) {
  const request = Request.fromRawDetails({
    url: shorten(url),
    sourceUrl: source,
    type: TYPES.has(type) ? type : 'other',
  });
  return request.isSupported && request.hostname ? request : null;
}

function pageOf(url) {
  const { hostname, domain, url: address } = Request.fromRawDetails({ url: shorten(url) });
  return hostname ? { url: address, hostname, domain } : null;
}

/** Engelleyen kural; açıkça izin verilmişse null; motorun görüşü yoksa undefined. */
function verdict(engine, request) {
  const { match, filter } = engine.match(request);
  if (match) return filter;
  return engine.exceptions.match(request) ? null : undefined;
}

/** Kural, sunucunun bütün adreslerini mi kapsıyor? */
function isHostRule(filter) {
  return filter.isHostnameAnchor() && !filter.hasFilter();
}

function refusesHost(name, source, site, lists) {
  const url = `https://${name}/`;
  const target = ask(url, 'document', source);
  if (!target || target.isFirstParty || site?.owns(target)) return false;

  const blocked = HOST_TYPES.map((type) => ask(url, type, source)).every((request) => {
    const own = site ? verdict(site.network, request) : undefined;
    return own === undefined ? Boolean(lists && verdict(lists.network, request)) : own !== null;
  });
  if (blocked) return true;

  for (const rules of [site, lists]) {
    if (!rules) continue;
    if (rules.popups.exceptions.match(target)) return false;
    // "*$popup,domain=…" gibi kurallar sayfadaki her sunucuyu reklam saydırırdı.
    if (rules.popups.filters.matchAll(target).some(isHostRule)) return true;
    if (rules === site && site.network.exceptions.match(target)) return false;
  }
  return false;
}

/** Kitaplık ikili kaynakları base64 metin olarak saklar. */
function toReply({ contentType, body }) {
  const [type, ...marks] = contentType.split(';');
  return marks.includes('base64')
    ? { contentType: type, body: Buffer.from(body, 'base64') }
    : { contentType: `${type}; charset=utf-8`, body: Buffer.from(body) };
}

/** Sayfadan gelen adları sınırlar; bütçe üç tür için ortaktır. */
function limitNames({ classes, ids, hrefs }) {
  let left = MAX_NAMES;
  const pick = (names, maxLength) => {
    const kept = (Array.isArray(names) ? names : []).slice(0, left)
      .filter((name) => typeof name === 'string' && name && name.length <= maxLength);
    left -= kept.length;
    return kept;
  };
  return {
    classes: pick(classes, MAX_NAME_LENGTH),
    ids: pick(ids, MAX_NAME_LENGTH),
    hrefs: pick(hrefs, MAX_HREF_LENGTH),
  };
}

/** Her sitede geçerli gizleme kuralları; kitaplık bunları eşleşmelerin arasında vermez. */
function baseRules(engine) {
  const delivered = new Set(engine.cosmetics.getGenericRules().map((filter) => filter.getId()));
  return engine.cosmetics.genericRules.getFilters().filter((filter) => !delivered.has(filter.getId()));
}

/** Bir istisnanın hangi kuralı kaldırdığını belirleyen metin. */
function textOf(filter) {
  return `${filter.isScriptInject() ? '+js' : ''}${filter.getSelector()}${filter.style ?? ''}`;
}

/**
 * Kuralları stile çevirir. Kitaplığın hazır stilinde geçersiz tek bir seçici
 * bütün grubu düşürür; `:is()` ise tanımadığı üyeyi atlar.
 */
function toStyles(filters) {
  const hidden = new Set();
  const css = new Set();
  const extended = new Map();

  for (const filter of filters) {
    if (filter.isScriptInject() || filter.isHtmlFiltering()) continue;
    const style = filter.hasCustomStyle() ? filter.getStyle() : HIDING;
    if (!isClosed(style) || RISKY_STYLE.test(style)) continue;

    const selector = filter.getSelector();
    if (filter.isExtended()) {
      const entry = toExtended(filter);
      if (entry) extended.set(filter.getId(), entry);
      if (entry?.attribute) css.add(`[${entry.attribute}]{${style}}`);
    } else if (isClosed(selector)) {
      if (filter.hasCustomStyle() || PSEUDO_ELEMENT.test(selector)) css.add(`${selector}{${style}}`);
      else hidden.add(selector);
    }
  }

  const selectors = [...hidden];
  for (let i = 0; i < selectors.length; i += SELECTORS_PER_RULE) {
    css.add(`:is(${selectors.slice(i, i + SELECTORS_PER_RULE).join(',')}){${HIDING}}`);
  }
  return {
    css: [...css].join('\n').replace(/[^\x00-\x7f]/gu, (c) => `\\${c.codePointAt(0).toString(16)} `),
    extended: [...extended.values()],
  };
}

function toExtended(filter) {
  try {
    const { element: ast, directive } = filter.getASTComponents();
    return directive
      ? { ast, remove: directive.name === 'remove', directive }
      : { ast, remove: false, attribute: filter.getStyleAttributeHash() };
  } catch {
    return null;
  }
}

/** Ayraçları ve tırnakları kapalı, yazıldığı kuralın dışına taşamayan metin mi? */
function isClosed(text) {
  if (/[{}\x00-\x08\x0a-\x1f\x7f]|<\//.test(text)) return false;
  const open = [];
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\') {
      i += 1;
      if (i === text.length) return false;
    } else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === '\'') {
      quote = c;
    } else if (c === '(' || c === '[') {
      open.push(c === '(' ? ')' : ']');
    } else if (c === ')' || c === ']') {
      if (open.pop() !== c) return false;
    } else if (c === '@' || (c === '/' && text[i + 1] === '*')) {
      return false;
    }
  }
  return !quote && !open.length;
}

/** Kuralın çağırdığı betiği kendi kapsamında çalışan, yalnızca ASCII bir metne çevirir. */
function scriptSource(filter, resources) {
  const { name, args } = filter.parseScript() || {};
  if (!name || !resources) return null;

  const scriptlet = resources.getRawScriptlet(name);
  const source = scriptlet
    ? [
      'const scriptletGlobals={};',
      ...resources.getScriptletDependencies(scriptlet),
      `(${scriptlet.body})(...${JSON.stringify(args)});`,
    ].join('\n')
    : resources.getSurrogate(name);
  if (!source) return null;

  return `(function(){${source}\n})();`
    .replace(/<\/(?=script)/gi, '<\\/')
    .replace(/<!--/g, '<\\!--')
    .replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

module.exports = new Blocker();
