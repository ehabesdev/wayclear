'use strict';

const os = require('node:os');
const { EventEmitter } = require('node:events');

/**
 * Ağ değişimini izler: Wi-Fi'dan telefona geçiş, VPN açma, uykudan dönme.
 *
 * Adres önbelleği ve açık DNS bağlantıları eski ağa aittir; değişince boşaltılır.
 * Ayrı bir süreç ya da yetki istemez, arayüz listesini birkaç saniyede bir okur.
 */
const INTERVAL_MS = 4000;

class NetWatch extends EventEmitter {
  constructor() {
    super();
    this.timer = null;
    this.signature = null;
  }

  start() {
    if (this.timer) return;
    this.signature = signature();
    this.timer = setInterval(() => this.check(), INTERVAL_MS);
    this.timer.unref?.();
  }

  check() {
    const current = signature();
    if (current === this.signature) return false;
    this.signature = current;
    this.emit('changed', { id: networkId() });
    return true;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

function addresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal);
}

function signature() {
  return addresses().map((a) => a.address).sort().join('|');
}

/** Bulunulan ağın kısa adı; öğrenilen yöntemler ağa göre saklanır. */
function networkId() {
  const v4 = addresses()
    .filter((a) => a.family === 'IPv4' && !a.address.startsWith('169.254.'))
    .map((a) => `${a.address.split('.').slice(0, 3).join('.')}.0/${a.cidr ? a.cidr.split('/')[1] : '24'}`)
    .sort();
  return v4.join('+') || 'none';
}

/** Genel IPv6 adresi yoksa AAAA sorgusu yalnızca zaman kaybıdır. */
function hasIpv6() {
  return addresses().some((a) => a.family === 'IPv6' && /^[23]/.test(a.address));
}

const isOnline = () => networkId() !== 'none' || hasIpv6();

module.exports = new NetWatch();
module.exports.networkId = networkId;
module.exports.isOnline = isOnline;
module.exports.hasIpv6 = hasIpv6;
