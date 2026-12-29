'use strict';

const log = require('./logger');
const { say } = require('./language');

/**
 * Gizli değerlerin (harici proxy parolaları) diskte şifrelenmesi.
 *
 * Electron'un `safeStorage` API'si kullanılır; Windows'ta bu DPAPI'ye karşılık
 * gelir ve şifrelenen değer yalnızca aynı kullanıcı hesabında, aynı makinede
 * çözülebilir. PowerShell üzerinden `ProtectedData` çağırmak da mümkündü ancak
 * her işlem için süreç doğurmayı ve parolayı komut satırından geçirmeyi
 * gerektirirdi.
 *
 * Şifreleme kullanılamadığında değer düz saklanır ve `available()` false döner;
 * çağıran bu durumu kullanıcıya bildirmekle yükümlüdür.
 */

const PREFIX = 'enc:v1:';
/** Önceki sürümün yazdığı değerler de okunur. */
const OLD_PREFIX = 'gecit-enc:v1:';

let cachedElectron;

/** Electron dışı ortamlarda (sınama araçları) modülün yüklenebilmesi için. */
function electron() {
  if (cachedElectron !== undefined) return cachedElectron;
  try {
    const mod = require('electron');
    cachedElectron = (mod && typeof mod === 'object') ? mod : null;
  } catch {
    cachedElectron = null;
  }
  return cachedElectron;
}

function safeStorage() {
  return electron()?.safeStorage || null;
}

/**
 * Şifreleme kullanılabilir mi?
 *
 * `safeStorage` yalnızca uygulama hazır olduktan sonra çalışır ve erken
 * çağrıda istisna fırlatabilir.
 */
function available() {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    return storage.isEncryptionAvailable() === true;
  } catch {
    return false;
  }
}

/** Değer bu modül tarafından mı şifrelenmiş? */
function isEncrypted(value) {
  return typeof value === 'string' && (value.startsWith(PREFIX) || value.startsWith(OLD_PREFIX));
}

/**
 * Düz metni şifreler. Şifreleme kullanılamıyorsa değeri olduğu gibi döndürür.
 */
function protect(plain) {
  const text = String(plain ?? '');
  if (!text) return '';
  if (isEncrypted(text)) return text;
  if (!available()) return text;

  try {
    return PREFIX + safeStorage().encryptString(text).toString('base64');
  } catch (err) {
    log.error('secrets', `Encryption failed: ${err.message}`);
    return text;
  }
}

/**
 * Şifreli değeri çözer. Düz metin verilirse olduğu gibi döner.
 *
 * Çözme başarısız olduğunda boş parola DÖNDÜRMEZ, hata fırlatır: boş parolayla
 * kurulan bağlantı sunucudan anlaşılmaz bir kimlik doğrulama hatası alır ve
 * asıl neden gizlenmiş olur.
 *
 * @throws {Error} şifreli bir değer çözülemediğinde
 */
function reveal(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (!isEncrypted(text)) return text;

  const storage = safeStorage();
  if (!storage) {
    throw new Error(say('The saved password cannot be read: Windows offers no encryption here.', 'Kayıtlı parola okunamıyor: Windows şifreleme desteği vermiyor.'));
  }

  try {
    const body = text.slice(text.startsWith(PREFIX) ? PREFIX.length : OLD_PREFIX.length);
    return storage.decryptString(Buffer.from(body, 'base64'));
  } catch (err) {
    log.warn('secrets', `Saved password could not be decrypted: ${err.message}`);
    throw new Error(say(
      'The saved password belongs to another Windows account or PC. Enter the proxy again.',
      'Kayıtlı parola başka bir Windows hesabına ya da bilgisayara ait. Vekili yeniden girin.',
    ));
  }
}

/**
 * Görüntüleme sürecine gönderilecek güvenli gösterim.
 *
 * Parola şifreli olsa bile arayüze aktarılmaz; orada yalnızca "kayıtlı bir
 * parola var mı" bilgisine ihtiyaç duyulur.
 */
function redactUpstream(upstream) {
  const { password, ...rest } = upstream;
  return { ...rest, hasPassword: Boolean(password) };
}

module.exports = { available, isEncrypted, protect, reveal, redactUpstream, PREFIX };
