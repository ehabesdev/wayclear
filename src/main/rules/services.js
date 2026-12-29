'use strict';

/**
 * Hazır paketler. Discord'a yalnızca discord.com ile girilmez: anlık bağlantı
 * discord.gg'den, ekler discordapp.net'ten gelir. Biri eksik kalırsa hizmet
 * yarım çalışır ve nedeni zor anlaşılır; bu yüzden adresler tek seçimle eklenir.
 * Alt adlar kendiliğinden kapsanır, listelerde yalnızca ana adresler durur.
 * İlk adres hizmetin asıl sitesidir. `program`: bilgisayara kurulan sürümü Windows'un
 * ara sunucu ayarına bakmayabilir, "Bütün programlar" gerekir.
 */

const { say } = require('../core/language');

const SERVICES = [
  {
    id: 'discord',
    name: 'Discord',
    description: { en: 'Chat, file sharing and the addresses voice calls start from.', tr: 'Sohbet, dosya paylaşımı ve sesli görüşmenin başladığı adresler.' },
    category: 'chat',
    program: true,
    domains: [
      'discord.com',      // oturum, web arayüzü, API
      'discord.gg',       // davet bağlantıları ve gerçek zamanlı ağ geçidi
      'discordapp.com',   // eski alan adı, hâlâ ek/CDN için kullanılıyor
      'discordapp.net',   // medya dağıtımı
      'discord.media',    // sesli görüşme sunucuları
    ],
  },
  {
    id: 'roblox',
    name: 'Roblox',
    description: { en: 'Web site and game launcher.', tr: 'Web sitesi ve oyunun açılışı.' },
    category: 'games',
    program: true,
    domains: ['roblox.com', 'rbxcdn.com'],
  },
  {
    id: 'wikipedia',
    name: 'Wikipedia',
    description: { en: 'Encyclopedia, dictionary and media archive.', tr: 'Ansiklopedi, sözlük ve ortak medya arşivi.' },
    category: 'tools',
    domains: [
      'wikipedia.org',
      'wikimedia.org',
      'wikidata.org',
      'wiktionary.org',
      'wikibooks.org',
      'wikisource.org',
      'wikiquote.org',
      'wikivoyage.org',
      'wikinews.org',
      'wikiversity.org',
      'mediawiki.org',
      'wikimediafoundation.org',
    ],
  },
  {
    id: 'x-twitter',
    name: 'X (Twitter)',
    description: { en: 'Site, media servers and short links.', tr: 'Site, medya sunucuları ve kısaltılmış bağlantılar.' },
    category: 'social',
    domains: ['x.com', 'twitter.com', 'twimg.com', 't.co'],
  },
  {
    id: 'instagram',
    name: 'Instagram',
    description: { en: 'Site and media servers.', tr: 'Site ve medya sunucuları.' },
    category: 'social',
    domains: ['instagram.com', 'cdninstagram.com', 'fbcdn.net'],
  },
  {
    id: 'telegram',
    name: 'Telegram',
    description: { en: 'Web version, desktop app and short links.', tr: 'Web sürümü, masaüstü uygulaması ve bağlantı kısaltıcı.' },
    category: 'chat',
    domains: ['telegram.org', 'telegram.me', 't.me', 'telegra.ph', 'telesco.pe'],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    description: { en: 'Web version and desktop app.', tr: 'Web sürümü ve masaüstü uygulaması.' },
    category: 'chat',
    domains: ['whatsapp.com', 'whatsapp.net', 'wa.me'],
  },
  {
    id: 'signal',
    name: 'Signal',
    description: { en: 'Desktop app.', tr: 'Masaüstü uygulaması.' },
    category: 'chat',
    program: true,
    domains: ['signal.org', 'signalusercontent.com', 'whispersystems.org'],
  },
  {
    id: 'youtube',
    name: 'YouTube',
    description: { en: 'Video playback, thumbnails and streaming servers.', tr: 'Video oynatma, küçük resimler ve akış sunucuları.' },
    category: 'video',
    domains: ['youtube.com', 'youtu.be', 'ytimg.com', 'googlevideo.com', 'ggpht.com'],
  },
  {
    id: 'twitch',
    name: 'Twitch',
    description: { en: 'Live streams and chat.', tr: 'Canlı yayın ve sohbet.' },
    category: 'video',
    domains: ['twitch.tv', 'ttvnw.net', 'jtvnw.net', 'twitchcdn.net'],
  },
  {
    id: 'vimeo',
    name: 'Vimeo',
    description: { en: 'Video hosting.', tr: 'Video yayını.' },
    category: 'video',
    domains: ['vimeo.com', 'vimeocdn.com'],
  },
  {
    id: 'reddit',
    name: 'Reddit',
    description: { en: 'Site, media and short links.', tr: 'Site, medya ve kısaltılmış bağlantılar.' },
    category: 'social',
    domains: ['reddit.com', 'redd.it', 'redditstatic.com', 'redditmedia.com'],
  },
  {
    id: 'soundcloud',
    name: 'SoundCloud',
    description: { en: 'Music streaming.', tr: 'Müzik dinleme.' },
    category: 'music',
    domains: ['soundcloud.com', 'sndcdn.com'],
  },
  {
    id: 'spotify',
    name: 'Spotify',
    description: { en: 'Web player and desktop app.', tr: 'Web oynatıcı ve masaüstü uygulaması.' },
    category: 'music',
    program: true,
    domains: ['spotify.com', 'scdn.co', 'spotifycdn.com'],
  },
  {
    id: 'steam',
    name: 'Steam',
    description: { en: 'Store, community and download servers.', tr: 'Mağaza, topluluk ve indirme sunucuları.' },
    category: 'games',
    program: true,
    domains: ['steampowered.com', 'steamcommunity.com', 'steamstatic.com', 'steamcontent.com'],
  },
  {
    id: 'openai',
    name: 'ChatGPT (OpenAI)',
    description: { en: 'Web app and API.', tr: 'Web uygulaması ve API.' },
    category: 'tools',
    domains: ['openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com'],
  },
  {
    id: 'github',
    name: 'GitHub',
    description: { en: 'Repositories, raw files and hosted pages.', tr: 'Depolar, ham dosyalar ve sayfa barındırma.' },
    category: 'tools',
    domains: ['github.com', 'githubusercontent.com', 'githubassets.com', 'github.io'],
  },
  {
    id: 'wattpad',
    name: 'Wattpad',
    description: { en: 'Stories.', tr: 'Hikâyeler.' },
    category: 'tools',
    domains: ['wattpad.com'],
  },
];

const SERVICE_BY_ID = Object.fromEntries(SERVICES.map((s) => [s.id, s]));

/** Arayüzde listelemek için hafif özet. */
function serviceSummaries() {
  return SERVICES.map((s) => ({
    id: s.id,
    name: s.name,
    description: say(s.description.en, s.description.tr),
    category: s.category,
    program: Boolean(s.program),
    domains: s.domains,
    domainCount: s.domains.length,
  }));
}

/** Paketten eklenecek siteler. `bundleId`, paket kaldırılırken elle eklenenlerin ayırt edilmesini sağlar. */
function sitesForService(serviceId) {
  const service = SERVICE_BY_ID[serviceId];
  return service ? service.domains.map((host) => ({ host, bundleId: service.id })) : [];
}

/** Her paketten bir site: asıl adresi, o silinmişse listede duran ilki. Pakete ait olmayanlar olduğu gibi döner. */
function mainSites(sites) {
  const main = new Map();
  for (const site of sites) {
    const service = SERVICE_BY_ID[site.bundleId];
    if (!service) { main.set(site.id, site); continue; }
    const best = main.get(service.id);
    if (!best || service.domains.indexOf(site.host) < service.domains.indexOf(best.host)) main.set(service.id, site);
  }
  return [...main.values()];
}

module.exports = {
  SERVICES,
  serviceSummaries,
  sitesForService,
  mainSites,
};
