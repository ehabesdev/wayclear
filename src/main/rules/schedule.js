'use strict';

const store = require('../core/store');
const { current, say } = require('../core/language');

/**
 * Zaman kuralları: seçilen gün ve saatlerde adresleri kapatır (`block`) ya da
 * yalnızca o saatlerde açar (`allow`). Kurallar site listesinden bağımsızdır.
 * Saatler yereldir; "akşam 9", bulunulan yerin akşam 9'udur.
 */

/** 0 = Pazar. `Date.getDay()` ile aynı sıra. */
const DAY_NAMES = {
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  tr: ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'],
};

/** "HH:MM" biçimini gün içindeki dakikaya çevirir; geçersizse null. */
function toMinutes(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;

  return hours * 60 + minutes;
}

/** Kural yapısal olarak kullanılabilir mi? */
function isUsable(rule) {
  if (!rule || rule.enabled === false) return false;
  if (!Array.isArray(rule.hosts) || !rule.hosts.length) return false;
  if (!Array.isArray(rule.days) || !rule.days.length) return false;

  const from = toMinutes(rule.from);
  const to = toMinutes(rule.to);
  if (from === null || to === null) return false;

  // Başlangıç ve bitiş aynıysa pencere ya boş ya da tüm gün olurdu; belirsiz
  // bir kuralı yorumlamaktansa kullanılamaz saymak doğru.
  return from !== to;
}

/**
 * Verilen an pencerenin içinde mi?
 *
 * Gece yarısını aşan pencereler (22:00–02:00) iki parçaya ayrılır: pencerenin
 * BAŞLADIĞI gün listelenmiş olmalıdır. Yani Pazartesi seçilmiş bir 22:00–02:00
 * penceresi, Pazartesi 22:00'den Salı 02:00'ye kadar sürer.
 */
function isWithin(rule, at = Date.now()) {
  if (!isUsable(rule)) return false;

  const date = new Date(at);
  const day = date.getDay();
  const minutes = date.getHours() * 60 + date.getMinutes();

  const from = toMinutes(rule.from);
  const to = toMinutes(rule.to);
  const days = rule.days.map(Number);

  if (from < to) {
    return days.includes(day) && minutes >= from && minutes < to;
  }

  // Gece yarısını aşıyor: ya bugün başlamış ve sürüyor, ya dün başlamış ve
  // henüz bitmemiş.
  const yesterday = (day + 6) % 7;
  if (days.includes(day) && minutes >= from) return true;
  return days.includes(yesterday) && minutes < to;
}

/** Kural bu ana makineyi kapsıyor mu? Alt alan adları da kapsanır. */
function covers(rule, hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;

  return rule.hosts.some((entry) => {
    const pattern = String(entry || '').trim().toLowerCase().replace(/^\*\./, '');
    if (!pattern) return false;
    return host === pattern || host.endsWith(`.${pattern}`);
  });
}

/**
 * Bir bağlantı zaman kurallarına takılıyor mu?
 *
 * @returns {{allow: boolean, reason: string}|null} ilgilenen kural yoksa null
 */
function evaluate({ host, at = Date.now() }) {
  const rules = store.get().schedules || [];

  for (const rule of rules) {
    if (!isUsable(rule) || !covers(rule, host)) continue;

    const inside = isWithin(rule, at);
    const blocked = rule.mode === 'allow' ? !inside : inside;
    if (!blocked) continue;

    return {
      allow: false,
      reason: rule.mode === 'allow'
        ? say(`"${rule.name}" allows it only ${describeWindow(rule)}.`, `"${rule.name}" buraya yalnızca ${describeWindow(rule)} izin veriyor.`)
        : say(`"${rule.name}" closes it ${describeWindow(rule)}.`, `"${rule.name}" burayı ${describeWindow(rule)} kapatıyor.`),
    };
  }

  return null;
}

/** Kuralın penceresini okunur biçimde anlatır. */
function describeWindow(rule) {
  const days = [...new Set(rule.days.map(Number))].sort();
  const allWeek = days.length === 7;
  const weekdays = days.length === 5 && days.every((d) => d >= 1 && d <= 5);

  let when;
  if (allWeek) when = say('every day', 'her gün');
  else if (weekdays) when = say('on weekdays', 'hafta içi');
  else when = days.map((d) => DAY_NAMES[current()][d]).join(', ');

  return say(`${when} ${rule.from}–${rule.to}`, `${when} ${rule.from}–${rule.to} arası`);
}

module.exports = { evaluate };
