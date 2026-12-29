'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Uygulama günlüğü. İki hedefe birden yazar:
 *   - disk (gunluk-YYYY-AA-GG.log)
 *   - bellek içi halka tampon → arayüzdeki canlı akış bunu okur
 */
class Logger extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.level = LEVELS.info;
    this.buffer = [];
    this.bufferLimit = 2000;
    this.stream = null;
    this.streamDay = null;
    this.logsDir = null;
  }

  /** Disk yazımını açar. Electron hazır olmadan çağrılmamalı. */
  attachDisk(logsDir) {
    this.logsDir = logsDir;
    this._rotate();
  }

  setLevel(name) {
    if (LEVELS[name]) this.level = LEVELS[name];
  }

  _rotate() {
    if (!this.logsDir) return;
    const day = new Date().toISOString().slice(0, 10);
    if (this.streamDay === day && this.stream) return;
    if (this.stream) this.stream.end();
    this.streamDay = day;
    this.stream = fs.createWriteStream(path.join(this.logsDir, `gunluk-${day}.log`), { flags: 'a' });
    this.stream.on('error', () => { this.stream = null; });
    this._prune();
  }

  /** 14 günden eski günlükleri siler. */
  _prune() {
    try {
      const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(this.logsDir)) {
        if (!name.startsWith('gunluk-') || !name.endsWith('.log')) continue;
        const full = path.join(this.logsDir, name);
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      }
    } catch { /* günlük temizliği kritik değil */ }
  }

  _write(level, scope, message, meta) {
    if (LEVELS[level] < this.level) return;
    const entry = {
      ts: Date.now(),
      level,
      scope,
      message: String(message),
      meta: meta === undefined ? null : meta,
    };

    this.buffer.push(entry);
    if (this.buffer.length > this.bufferLimit) {
      this.buffer.splice(0, this.buffer.length - this.bufferLimit);
    }
    this.emit('entry', entry);

    this._rotate();
    if (this.stream) {
      const time = new Date(entry.ts).toISOString();
      const tail = meta === undefined ? '' : ` ${safeJson(meta)}`;
      this.stream.write(`${time} ${level.toUpperCase().padEnd(5)} [${scope}] ${entry.message}${tail}\n`);
    }
  }

  debug(scope, message, meta) { this._write('debug', scope, message, meta); }
  info(scope, message, meta) { this._write('info', scope, message, meta); }
  warn(scope, message, meta) { this._write('warn', scope, message, meta); }
  error(scope, message, meta) {
    if (message instanceof Error) {
      this._write('error', scope, message.message, { stack: message.stack, ...(meta || {}) });
    } else {
      this._write('error', scope, message, meta);
    }
  }

  /** Arayüz açıldığında geçmişi doldurmak için. */
  recent(limit = 400) {
    return this.buffer.slice(-limit);
  }

  clear() {
    this.buffer = [];
  }
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return '[not serialisable]'; }
}

module.exports = new Logger();
