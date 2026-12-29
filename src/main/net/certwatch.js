'use strict';

const { SideStore } = require('../core/sidestore');
const probe = require('./probe');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Sertifika değişim gözlemi.
 *
 * Bir sitenin sunduğu TLS sertifikası beklenmedik biçimde değiştiğinde,
 * bağlantının araya girilerek açıldığının işareti olabilir.
 *
 * Yanlış alarm burada asıl tehlikedir. Sertifikalar meşru nedenlerle sürekli
 * değişir: kısa ömürlü sertifikalar birkaç ayda bir yenilenir, dağıtım ağları
 * aynı ad için sunucuya göre farklı sertifika sunar. Her parmak izi değişimini
 * bildirmek kullanıcıyı boğar ve uyarıyı değersizleştirir — bir süre sonra
 * hepsi görmezden gelinir, gerçek olan da dahil.
 *
 * Bu yüzden yalnızca üç durum bildirilir:
 *   - zincir genel köklerle doğrulanmıyor
 *   - sertifika bu ana makineye ait değil
 *   - güven çıpası (zincirin ucundaki makam) değişti
 *
 * Yaprak sertifikanın parmak izi bilerek yok sayılır; kalıcı olan ve
 * değiştiğinde anlam taşıyan bilgi çıpadır.
 */

/** Aynı hedef bu süre dolmadan yeniden yoklanmaz. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const MAX_HOSTS = 400;

const state = new SideStore('certwatch', { hosts: {}, findings: [] });

function hosts() {
  return state.get().hosts;
}

/**
 * Bir hedefi yoklar ve kayıtla karşılaştırır.
 *
 * @returns {object|null} bildirilmeye değer bir bulgu varsa
 */
async function check(hostname, { force = false } = {}) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return null;

  const known = hosts()[host];
  if (!force && known && Date.now() - known.checkedAt < CHECK_INTERVAL_MS) return null;

  const result = await probe.probe(host, { label: 'certwatch', force });

  // Ulaşılamayan hedef bir bulgu değil: ağ sorunu ile araya girme aynı
  // görünmez, ve erişilemeyen bir site hakkında güvenlik iddiası kurulamaz.
  if (!result.ok) return null;

  const finding = compare(known, result, host);

  hosts()[host] = {
    anchor: result.cert.anchor,
    anchorFingerprint: result.cert.anchorFingerprint,
    issuer: result.cert.issuer,
    checkedAt: Date.now(),
    trusted: result.trusted,
    identityOk: result.identityOk,
  };
  evict();
  state.touch();

  if (finding) remember(finding);
  return finding;
}

/**
 * İki gözlem arasındaki fark bildirilmeye değer mi? Süresi geçmiş sertifika
 * bulgu değildir; onu site durumu zaten söyler.
 */
function compare(known, result, host) {
  const base = { host, at: Date.now(), anchor: result.cert.anchor, issuer: result.cert.issuer };

  if (!result.trusted) {
    return result.trustError === 'CERT_HAS_EXPIRED' ? null : { ...base, kind: 'untrusted', reason: result.trustError };
  }
  if (!result.identityOk) return { ...base, kind: 'wrong-name', reason: result.mismatch };

  // İlk gözlem karşılaştırılacak bir şey vermiyor; yalnızca kaydedilir.
  if (!known || !known.anchorFingerprint) return null;
  return known.anchorFingerprint === result.cert.anchorFingerprint
    ? null
    : { ...base, kind: 'issuer-changed', previousAnchor: known.anchor };
}

/** Bulgunun düz sözlerle anlatımı. */
function explain({ host, kind, anchor, previousAnchor }) {
  if (kind === 'untrusted') {
    return say(
      `The certificate of ${host} is not signed by a known authority. Someone may be reading the connection. Do not enter passwords there for now.`,
      `${host} sitesinin sertifikası tanınan bir kurumca imzalanmamış. Bağlantıyı biri okuyor olabilir. Şimdilik oraya parola yazmayın.`,
    );
  }
  if (kind === 'wrong-name') {
    return say(
      `The certificate shown for ${host} belongs to another address. Do not enter passwords there for now.`,
      `${host} için gösterilen sertifika başka bir adrese ait. Şimdilik oraya parola yazmayın.`,
    );
  }
  return say(
    `The certificate of ${host} now comes from "${anchor}"; before it was "${previousAnchor}". Sites do change their provider, so this alone is not a reason to worry.`,
    `${host} sertifikasını artık "${anchor}" veriyor; önceden "${previousAnchor}" veriyordu. Siteler sağlayıcı değiştirebilir, tek başına endişe nedeni değildir.`,
  );
}

/** Bulguyu saklar; aynı hedef ve tür için tekrar biriktirilmez. */
function remember(finding) {
  const list = state.get().findings;
  const existing = list.findIndex((f) => f.host === finding.host && f.kind === finding.kind);

  if (existing >= 0) list[existing] = { ...finding, seen: (list[existing].seen || 1) + 1 };
  else list.push({ ...finding, seen: 1 });

  state.touch();
  log.warn('certificate', `${finding.host}: ${finding.kind}`, { reason: finding.reason });
}

/** Açık bulgular. */
function findings() {
  return [...state.get().findings];
}

/** Kullanıcı bulguyu gördü; listeden düşer. */
function acknowledge(host, kind) {
  const list = state.get().findings;
  const next = list.filter((f) => !(f.host === host && (!kind || f.kind === kind)));
  state.get().findings = next;
  state.touch();
  return { removed: list.length - next.length };
}

/**
 * Kullanıcının listesindeki siteleri sırayla yoklar.
 *
 * Yalnızca kullanıcının kendi eklediği siteler gözlenir: rastgele adresleri
 * yoklamak hem gereksiz trafik hem de tarama geçmişine dokunmak olurdu.
 */
async function sweep() {
  const sites = store.get().sites.filter((site) => site.enabled !== false);
  const results = [];

  for (const site of sites) {
    try {
      const finding = await check(site.host);
      if (finding) results.push(finding);
    } catch (err) {
      log.debug('certificate', `${site.host} could not be checked: ${err.message}`);
    }
  }

  return results;
}

function evict() {
  const map = hosts();
  const keys = Object.keys(map);
  if (keys.length <= MAX_HOSTS) return;

  keys
    .sort((a, b) => (map[a].checkedAt || 0) - (map[b].checkedAt || 0))
    .slice(0, keys.length - MAX_HOSTS)
    .forEach((key) => delete map[key]);
}

function clear() {
  state.update((data) => { data.hosts = {}; data.findings = []; });
}

module.exports = { check, sweep, findings, explain, acknowledge, clear, MAX_HOSTS };
