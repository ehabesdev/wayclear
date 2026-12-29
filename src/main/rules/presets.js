'use strict';

/**
 * Tek kural kaynağı, iki uygulama noktası:
 *   - DNS motoru  → `domains` listesini kullanır (alan adı çözümlenmez)
 *   - Proxy motoru → `domains` + `urlPatterns` + `hideSelectors` kullanır
 *
 * Kozmetik seçiciler yalnızca MITM açık olan sitelerde enjekte edilir.
 */

const { say } = require('../core/language');

const DOH_PROVIDERS = {
  cloudflare: {
    id: 'cloudflare',
    name: 'Cloudflare',
    url: 'https://cloudflare-dns.com/dns-query',
    // Son ikisi, ilk ikisinin kapalı olduğu bazı Vodafone hatları için.
    ips: ['1.1.1.1', '1.0.0.1', '162.159.36.1', '162.159.46.1'],
    note: { en: 'Fast. Promises not to keep logs.', tr: 'Hızlı. Kayıt tutmayacağını taahhüt ediyor.' },
  },
  'cloudflare-security': {
    id: 'cloudflare-security',
    name: 'Cloudflare Security',
    url: 'https://security.cloudflare-dns.com/dns-query',
    ips: ['1.1.1.2', '1.0.0.2'],
    note: { en: 'Also refuses addresses known for malware.', tr: 'Zararlı yazılım adreslerini de geri çevirir.' },
  },
  quad9: {
    id: 'quad9',
    name: 'Quad9',
    url: 'https://dns.quad9.net/dns-query',
    ips: ['9.9.9.9', '149.112.112.112'],
    note: { en: 'Swiss foundation. Refuses addresses known for malware.', tr: 'İsviçre vakfı. Zararlı yazılım adreslerini geri çevirir.' },
  },
  google: {
    id: 'google',
    name: 'Google',
    url: 'https://dns.google/dns-query',
    ips: ['8.8.8.8', '8.8.4.4'],
    note: { en: 'Widely used and stable.', tr: 'Yaygın ve kararlı.' },
  },
  adguard: {
    id: 'adguard',
    name: 'AdGuard',
    url: 'https://dns.adguard-dns.com/dns-query',
    ips: ['94.140.14.14', '94.140.15.15', '94.140.14.140'],
    note: { en: 'Also refuses ad servers, for every program that uses it.', tr: 'Reklam sunucularını da geri çevirir.' },
  },
  mullvad: {
    id: 'mullvad',
    name: 'Mullvad',
    url: 'https://dns.mullvad.net/dns-query',
    ips: ['194.242.2.2'],
    note: { en: 'Privacy oriented, keeps no logs.', tr: 'Gizlilik odaklı, kayıt tutmaz.' },
  },
  custom: {
    id: 'custom',
    name: 'Custom',
    url: '',
    ips: [],
    note: { en: 'Your own DNS over HTTPS address.', tr: 'Kendi DNS over HTTPS adresiniz.' },
  },
};

/**
 * Hazır filtre paketleri.
 * `domains`      : bu alan adı (ve alt alanları) tamamen engellenir
 * `urlPatterns`  : tam URL üzerinde çalışan basit joker desenler
 * `hideSelectors`: sayfaya enjekte edilen CSS seçicileri
 */
const PRESETS = [
  {
    id: 'reklam-global',
    name: { en: 'Large ad networks', tr: 'Büyük reklam ağları' },
    description: { en: 'Works even before the filter lists are downloaded.', tr: 'Filtre listeleri inmeden de çalışır.' },
    domains: [
      'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
      'adservice.google.com', 'pagead2.googlesyndication.com', 'adnxs.com',
      'adsrvr.org', 'rubiconproject.com', 'pubmatic.com', 'openx.net',
      'criteo.com', 'criteo.net', 'taboola.com', 'outbrain.com',
      'zedo.com', 'adform.net', 'smartadserver.com', 'casalemedia.com',
      'contextweb.com', 'sharethrough.com', 'teads.tv', 'indexexchange.com',
      'bidswitch.net', 'yieldmo.com', 'media.net', 'amazon-adsystem.com',
      'advertising.com', 'adtechus.com', 'servedbyadbutler.com',
      'propellerads.com', 'popads.net', 'popcash.net', 'adcash.com',
      'exoclick.com', 'juicyads.com', 'trafficjunky.com', 'mgid.com',
      'revcontent.com', 'adsterra.com', 'hilltopads.net', 'clickadu.com',
    ],
    urlPatterns: [
      '*/ads/*', '*/adserver/*', '*/advert/*', '*/banners/*',
      '*/pagead/*', '*prebid*.js', '*/adsbygoogle.js',
    ],
    hideSelectors: [
      'ins.adsbygoogle', '[id^="google_ads_"]', '[id^="div-gpt-ad"]',
      'iframe[src*="doubleclick.net"]', 'iframe[src*="googlesyndication"]',
      '[class*="taboola"]', '[id*="taboola"]', '[id*="outbrain"]',
      '[class^="ad-container"]', '[class^="ad-wrapper"]', '[class^="ad-slot"]',
      '[data-ad-slot]', '[data-ad-client]', 'aside[aria-label*="Reklam"]',
    ],
  },
  {
    id: 'izleyici-global',
    name: { en: 'Trackers', tr: 'İzleyiciler' },
    description: { en: 'Behaviour tracking and analytics.', tr: 'Davranış takibi ve ölçüm.' },
    domains: [
      'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
      'hotjar.com', 'hotjar.io', 'mixpanel.com', 'segment.io', 'segment.com',
      'amplitude.com', 'fullstory.com', 'mouseflow.com', 'crazyegg.com',
      'clarity.ms', 'quantserve.com', 'scorecardresearch.com',
      'chartbeat.com', 'newrelic.com', 'nr-data.net', 'branch.io',
      'appsflyer.com', 'adjust.com', 'kochava.com', 'braze.com',
      'matomo.cloud', 'plausible.io', 'heapanalytics.com',
      'yandex-metrica.com', 'mc.yandex.ru', 'webvisor.com',
    ],
    urlPatterns: ['*/collect?*', '*/track?*', '*/pixel.gif*', '*/beacon*'],
    hideSelectors: [],
  },
  {
    id: 'sosyal-widget',
    name: { en: 'Social media buttons', tr: 'Sosyal medya düğmeleri' },
    description: { en: 'Like and share buttons and the trackers inside them.', tr: 'Beğen ve paylaş düğmeleriyle içlerindeki izleyiciler.' },
    domains: [
      'connect.facebook.net', 'platform.twitter.com', 'platform.linkedin.com',
      'apis.google.com', 'assets.pinterest.com', 'widgets.pinterest.com',
      'analytics.tiktok.com', 'business-api.tiktok.com',
    ],
    urlPatterns: ['*/plugins/like.php*', '*/widgets.js'],
    hideSelectors: ['.fb-like', '.twitter-share-button', '[class*="social-share"]'],
  },
  {
    id: 'kozmetik-genel',
    name: { en: 'Empty ad boxes', tr: 'Boş reklam kutuları' },
    description: { en: 'Leftover ad frames, sticky bars and overlays.', tr: 'Geride kalan reklam çerçeveleri, yapışkan bantlar ve katmanlar.' },
    domains: [],
    urlPatterns: [],
    hideSelectors: [
      '[class*="sticky-ad"]', '[class*="ad-sticky"]', '[class*="reklam"]',
      '[id*="reklam"]', '[class*="banner-ad"]', '[class*="advertisement"]',
      '[class*="sponsored"]:not(article)', '[aria-label="advertisement" i]',
      'div[class*="interstitial"]', 'div[class*="overlay-ad"]',
    ],
  },
  {
    id: 'cerez-bildirimi',
    name: { en: 'Cookie notices', tr: 'Çerez bildirimleri' },
    description: { en: 'Hides consent layers and lets the page scroll again.', tr: 'Onay katmanlarını gizler, sayfayı yeniden kaydırılır yapar.' },
    domains: [
      'cookielaw.org', 'cookiebot.com', 'onetrust.com', 'trustarc.com',
      'quantcast.mgr.consensu.org', 'consent.cookiebot.com',
    ],
    urlPatterns: [],
    hideSelectors: [
      '#onetrust-consent-sdk', '#CybotCookiebotDialog', '.cc-window',
      '[id*="cookie-banner"]', '[class*="cookie-banner"]',
      '[class*="cookie-consent"]', '[id*="gdpr"]', '[class*="gdpr-"]',
    ],
    unlockScroll: true,
  },
  {
    id: 'video-reklam',
    name: { en: 'Video ads', tr: 'Video reklamları' },
    description: { en: 'Ads that players load before the video.', tr: 'Oynatıcıların videodan önce yüklediği reklamlar.' },
    domains: [
      'imasdk.googleapis.com', 'googleads.g.doubleclick.net',
      'static.doubleclick.net', 'ad.doubleclick.net',
      'spotxchange.com', 'spotx.tv', 'freewheel.tv', 'stickyadstv.com',
      'innovid.com', 'tremorhub.com', 'springserve.com',
    ],
    urlPatterns: ['*/vast*', '*/vmap*', '*ima3.js', '*/pubads*'],
    hideSelectors: ['.video-ads', '.ima-ad-container', '[class*="preroll"]'],
  },
  {
    id: 'bildirim-spam',
    name: { en: 'Notification spam', tr: 'Bildirim tuzakları' },
    description: { en: 'Services that push notifications and take over tabs.', tr: 'Zorla bildirim isteyen ve sekme çalan hizmetler.' },
    domains: [
      'onesignal.com', 'pushcrew.com', 'pushengage.com', 'sendpulse.com',
      'notix.io', 'push-notification.org', 'subscribers.com',
      'webpushs.com', 'pushnews.eu',
    ],
    urlPatterns: ['*/OneSignalSDK*'],
    hideSelectors: ['.onesignal-slidedown-container', '[class*="push-prompt"]'],
  },
];

const PRESET_BY_ID = Object.fromEntries(PRESETS.map((p) => [p.id, p]));

/** DNS motoru için: açık paketlerin tüm alan adlarını tek küme hâlinde verir. */
function domainsForPresets(presetIds) {
  const set = new Set();
  for (const id of presetIds || []) {
    const preset = PRESET_BY_ID[id];
    if (!preset) continue;
    for (const domain of preset.domains) set.add(domain);
  }
  return set;
}

/** Proxy motoru için: bir sitenin açık paketlerinden birleşik kural seti. */
function rulesForPresets(presetIds) {
  const domains = new Set();
  const urlPatterns = [];
  const hideSelectors = [];
  let unlockScroll = false;

  for (const id of presetIds || []) {
    const preset = PRESET_BY_ID[id];
    if (!preset) continue;
    for (const d of preset.domains) domains.add(d);
    urlPatterns.push(...preset.urlPatterns);
    hideSelectors.push(...preset.hideSelectors);
    if (preset.unlockScroll) unlockScroll = true;
  }

  return { domains, urlPatterns, hideSelectors: [...new Set(hideSelectors)], unlockScroll };
}

/** Arayüzde listelemek için hafif özet (dev diziler gönderilmez). */
function presetSummaries() {
  return PRESETS.map((p) => ({
    id: p.id,
    name: say(p.name.en, p.name.tr),
    description: say(p.description.en, p.description.tr),
    domainCount: p.domains.length,
    selectorCount: p.hideSelectors.length,
  }));
}

module.exports = {
  DOH_PROVIDERS,
  PRESETS,
  domainsForPresets,
  rulesForPresets,
  presetSummaries,
};
