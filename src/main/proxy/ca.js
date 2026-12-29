'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const forge = require('node-forge');

const { CA_NAME } = require('../core/product');
const paths = require('../core/paths');
const secrets = require('../core/secrets');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

const { pki, asn1 } = forge;

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_LIMIT = 500;
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const ROOT_KEYS = [
  'HKCU\\Software\\Microsoft\\SystemCertificates\\Root\\Certificates',
  'HKLM\\SOFTWARE\\Microsoft\\SystemCertificates\\ROOT\\Certificates',
];

/**
 * Yerel kök sertifika.
 *
 * Reklam filtresi, listeye eklenen sitelerde sayfayı okuyabilmek için araya
 * girer; tarayıcının bunu kabul etmesi için gereken kök sertifika bu
 * bilgisayarda üretilir ve yalnızca kullanıcının kendi deposuna kurulur.
 * Özel anahtar diskte Windows hesabına bağlı olarak şifreli durur.
 *
 * İmzalar Node'un yerel `crypto` modülüyle atılır; saf JS ile imzalamak her yeni
 * adreste yüzlerce milisaniye tutuyordu.
 */
class CertificateAuthority extends EventEmitter {
  constructor() {
    super();
    this.cert = null;          // forge sertifikası
    this.certPem = null;
    this.key = null;           // KeyObject
    this.leaf = null;          // { keyPem, publicKey }
    this.contexts = new Map(); // ana makine → SecureContext
    /** Windows deposunda duruyor mu; güvenilmiyorsa hiçbir siteye araya girilmez. */
    this.trusted = false;
  }

  isReady() {
    return Boolean(this.cert && this.key);
  }

  /** Diskteki kök sertifikayı yükler, yoksa ya da süresi dolmuşsa üretir. */
  ensure() {
    if (this.isReady()) return this.info();
    if (!this._load()) this._generate();

    // Bütün siteler tek anahtar çiftini paylaşır; anahtar zaten yalnızca burada.
    const pair = generatePair();
    this.leaf = { keyPem: pair.privateKey, publicKey: pki.publicKeyFromPem(pair.publicKey) };
    return this.info();
  }

  _load() {
    try {
      const certPem = fs.readFileSync(paths.caCertFile(), 'utf8');
      const stored = fs.readFileSync(paths.caKeyFile(), 'utf8');
      const cert = pki.certificateFromPem(certPem);
      const key = crypto.createPrivateKey(secrets.reveal(stored.trim()));

      if (cert.validity.notAfter < new Date()) {
        log.warn('certificate', 'Root certificate has expired, creating a new one');
        return false;
      }
      if (!new crypto.X509Certificate(certPem).checkPrivateKey(key)) throw new Error('key does not match the certificate');

      this.cert = cert;
      this.certPem = certPem;
      this.key = key;
      if (!secrets.isEncrypted(stored.trim())) this._writeKey(stored);
      return true;
    } catch (err) {
      if (err.code !== 'ENOENT') log.error('certificate', `Root certificate could not be read, creating a new one: ${err.message}`);
      return false;
    }
  }

  _generate() {
    const pair = generatePair();
    const cert = pki.createCertificate();
    cert.publicKey = pki.publicKeyFromPem(pair.publicKey);
    cert.serialNumber = randomSerial();
    cert.validity.notBefore = new Date(Date.now() - DAY_MS);   // saat kayması payı
    cert.validity.notAfter = new Date(Date.now() + (store.get().ca.validDays || 825) * DAY_MS);
    const owner = [
      { name: 'commonName', value: CA_NAME },
      { name: 'organizationName', value: CA_NAME.split(' ')[0] },
    ];
    cert.setSubject(owner);
    cert.setIssuer(owner);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true, pathLenConstraint: 0 },
      { name: 'keyUsage', critical: true, keyCertSign: true, cRLSign: true },
      { name: 'subjectKeyIdentifier' },
    ]);

    this.key = crypto.createPrivateKey(pair.privateKey);
    this.certPem = sign(cert, this.key);
    this.cert = pki.certificateFromPem(this.certPem);
    this.contexts.clear();

    paths.caDir();
    fs.writeFileSync(paths.caCertFile(), this.certPem, 'utf8');
    this._writeKey(pair.privateKey);
    this._setTrusted(false);
    log.info('certificate', 'Root certificate created');
  }

  _writeKey(pem) {
    fs.writeFileSync(paths.caKeyFile(), secrets.protect(pem), { encoding: 'utf8', mode: 0o600 });
  }

  info() {
    if (!this.cert) return { generated: false, trusted: false };
    return {
      generated: true,
      trusted: this.trusted,
      subject: this.cert.subject.getField('CN')?.value || '',
      fingerprint: new crypto.X509Certificate(this.certPem).fingerprint256,
      notBefore: this.cert.validity.notBefore.getTime(),
      notAfter: this.cert.validity.notAfter.getTime(),
      certPath: paths.caCertFile(),
      keyProtected: secrets.available(),
      installedInStore: this.trusted,
    };
  }

  /** Bu ana makine için TLS bağlamı; ilk istekte sertifikası üretilir. */
  contextFor(hostname) {
    const host = String(hostname).toLowerCase();
    let context = this.contexts.get(host);
    if (context) return context;

    this.ensure();
    context = tls.createSecureContext({ key: this.leaf.keyPem, cert: this._issue(host) + this.certPem });
    this.contexts.set(host, context);
    if (this.contexts.size > CACHE_LIMIT) this.contexts.delete(this.contexts.keys().next().value);
    return context;
  }

  _issue(host) {
    const cert = pki.createCertificate();
    cert.publicKey = this.leaf.publicKey;
    cert.serialNumber = randomSerial();
    cert.validity.notBefore = new Date(Date.now() - DAY_MS);
    cert.validity.notAfter = new Date(Date.now() + 397 * DAY_MS);
    cert.setSubject([{ name: 'commonName', value: host.slice(0, 64) }]);
    cert.setIssuer(this.cert.subject.attributes);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: host }] },
      { name: 'authorityKeyIdentifier', keyIdentifier: this.cert.generateSubjectKeyIdentifier().getBytes() },
    ]);
    return sign(cert, this.key);
  }

  // ---------------------------------------------------- Windows sertifika deposu

  /** Windows bir onay penceresi gösterir; kullanıcı ne kurduğunu görür. */
  async installToStore() {
    this.ensure();
    try {
      await run('certutil.exe', ['-user', '-addstore', 'Root', paths.caCertFile()], 180_000);
    } catch (err) {
      log.warn('certificate', `Root certificate was not installed: ${err.message}`);
    }
    const ok = await this.verifyInstalled();
    if (ok) log.info('certificate', 'Root certificate installed');
    return ok ? { ok } : { ok, error: say(
      'The certificate was not installed. Choose "Yes" in the window that Windows shows.',
      'Sertifika kurulmadı. Windows\'un gösterdiği pencerede "Evet"i seçin.',
    ) };
  }

  async removeFromStore() {
    if (!this.isReady() && !this._load()) return { ok: true };
    if (!await this.verifyInstalled()) return { ok: true };
    await this.deleteFromStore(this._thumbprint());
    const left = await this.verifyInstalled();
    if (!left) log.info('certificate', 'Root certificate removed');
    return left ? { ok: false, error: say('The certificate is still installed. Choose "Yes" in the window that Windows shows.', 'Sertifika yerinde duruyor. Windows\'un gösterdiği pencerede "Evet"i seçin.') } : { ok: true };
  }

  /** @returns {Promise<boolean>} parmak izi verilen sertifika artık depoda değilse true */
  async deleteFromStore(thumbprint) {
    try {
      await run('certutil.exe', ['-user', '-delstore', 'Root', thumbprint], 180_000);
    } catch (err) {
      log.warn('certificate', `Root certificate was not removed: ${err.message}`);
    }
    return !await this.isInStore(thumbprint);
  }

  /** Ayar dosyasına değil, doğrudan Windows'un deposuna bakar. */
  async isInStore(thumbprint) {
    const found = await Promise.all(ROOT_KEYS.map((key) => (
      run('reg.exe', ['query', `${key}\\${thumbprint}`], 10_000).then(() => true, () => false)
    )));
    return found.includes(true);
  }

  /** Özel anahtarı ve sertifika dosyalarını diskten siler. */
  forget() {
    fs.rmSync(paths.caCertFile(), { force: true });
    fs.rmSync(paths.caKeyFile(), { force: true });
    this.cert = null;
    this.certPem = null;
    this.key = null;
    this.leaf = null;
    this.contexts.clear();
  }

  /** Eski kök sertifikayı depodan kaldırır, anahtarıyla birlikte siler ve yenisini üretir. */
  async renew() {
    const removed = await this.removeFromStore();
    if (!removed.ok) return removed;

    this.forget();
    return { ok: true, info: this.ensure() };
  }

  async verifyInstalled() {
    if (!this.isReady()) this.ensure();
    this._setTrusted(await this.isInStore(this._thumbprint()));
    return this.trusted;
  }

  _setTrusted(value) {
    const { ca } = store.get();
    if (ca.installedInStore !== value) store.patch({ ca: { installedInStore: value } }, 'ca');
    if (this.trusted === value) return;
    this.trusted = value;
    this.emit('trust', value);
  }

  _thumbprint() {
    return new crypto.X509Certificate(this.certPem).fingerprint.replaceAll(':', '');
  }
}

// ------------------------------------------------------------------- yardımcı

function generatePair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

/** forge sertifikayı kurar, imzayı Node atar. */
function sign(cert, key) {
  cert.signatureOid = pki.oids.sha256WithRSAEncryption;
  cert.siginfo.algorithmOid = cert.signatureOid;
  cert.tbsCertificate = pki.getTBSCertificate(cert);
  const der = Buffer.from(asn1.toDer(cert.tbsCertificate).getBytes(), 'binary');
  cert.signature = crypto.sign('sha256', der, key).toString('binary');
  return pki.certificateToPem(cert);
}

/**
 * İlk bayt 40–7F arasında tutulur: büyüğü sayıyı eksi yapar, sıfırla başlayanı
 * da OpenSSL geçersiz sayar; site o zaman hiç açılmazdı.
 */
function randomSerial() {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x3f) | 0x40;
  return bytes.toString('hex');
}

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(path.join(SYSTEM32, command), args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim().split('\n')[0]));
      else resolve(stdout);
    });
  });
}

module.exports = new CertificateAuthority();
