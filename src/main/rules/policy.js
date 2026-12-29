'use strict';

const log = require('../core/logger');

/**
 * Bir bağlantıya izin verilip verilmeyeceğine karar verilen tek yer. Tarayıcı
 * vekili de SOCKS5 kapısı da buraya sorar; kural yokken hemen döner.
 */

const ALLOWED = Object.freeze({ allow: true, reason: null });
const rules = [];

/** @param {(context: { host: string, at: number }) => ({ allow: boolean, reason?: string }|null)} check  ilgilenmiyorsa null döner */
function register(name, check) {
  rules.push({ name, check });
}

const isActive = () => rules.length > 0;

/** @returns {{ allow: boolean, reason: string|null }} */
function evaluate(context) {
  for (const { name, check } of rules) {
    try {
      const verdict = check(context);
      if (verdict && !verdict.allow) return { allow: false, reason: verdict.reason || name };
    } catch (err) {
      // Bozuk bir kural interneti kesmemeli.
      log.error('policy', `"${name}" failed: ${err.message}`);
    }
  }
  return ALLOWED;
}

module.exports = { register, isActive, evaluate };
