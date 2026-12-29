'use strict';

const windows = require('./windows');
const { NAME } = require('../core/product');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Giden UDP/443'ü (HTTP/3) kapatan güvenlik duvarı kuralı.
 *
 * Vekil ayarına uymayan programlar HTTP/3 ile bizi atlayabilir; kural onları
 * TCP'ye döndürür. Yalnızca "Bütün programlar" kipinde kullanılır. DNS, oyun ve
 * sesli görüşme bağlantıları etkilenmez.
 */

const RULE_NAME = `${NAME} - HTTP/3 (UDP 443)`;
/** 0.1 sürümünün kuralı; kaldırırken o da aranır. */
const OLD_NAMES = ['Gecit - QUIC (UDP 443) engelle'];

const RULES_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules';

/** Kural kayıt defterinden okunur; `Get-NetFirewallRule` izinsiz süreçte hep boş döner. */
async function status() {
  const text = await windows.reg(['query', RULES_KEY, '/f', '(UDP 443)', '/d']).catch(() => '');
  return { exists: [RULE_NAME, ...OLD_NAMES].some((name) => text.includes(`Name=${name}|`)) };
}

/** Betikler dışarı da verilir: DNS değişirken aynı izinle çalışır, kullanıcıya ikinci kez sorulmaz. */
const REMOVE = [RULE_NAME, ...OLD_NAMES]
  .map((name) => `Get-NetFirewallRule -DisplayName '${windows.escapePs(name)}' -ErrorAction Ignore | Remove-NetFirewallRule -ErrorAction Stop`);
const ADD = `  ${REMOVE.join('\n  ')}
  New-NetFirewallRule -DisplayName '${windows.escapePs(RULE_NAME)}' -Direction Outbound -Action Block -Protocol UDP -RemotePort 443 -Profile Any -ErrorAction Stop | Out-Null`;

async function enable() {
  if ((await status()).exists) return { ok: true };
  return verify(true, await windows.runElevated(ADD, 'HTTP/3 rule'));
}

async function disable() {
  if (!(await status()).exists) return { ok: true };
  return verify(false, await windows.runElevated(REMOVE.join('\n'), 'removing the HTTP/3 rule'));
}

async function verify(wanted, result) {
  const { exists } = await status();
  if (exists === wanted) {
    log.info('system', wanted ? 'HTTP/3 rule added' : 'HTTP/3 rule removed');
    return { ok: true };
  }
  return { ok: false, cancelled: result.cancelled, error: result.error || say('Windows did not change the firewall rule.', 'Windows güvenlik duvarı kuralını değiştirmedi.') };
}

module.exports = { status, enable, disable, ADD, REMOVE, RULE_NAME };
