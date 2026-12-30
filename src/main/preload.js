'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Arayüzün ana sürece açılan tek kapısı. Yalnızca burada adı geçen işlevler
 * çağrılabilir; hepsi `{ ok, ... }` ya da `{ ok: false, error }` döner.
 */
const CALLS = {
  app: ['start', 'status', 'openLink', 'openDataFolder', 'copy', 'checkOld', 'removeOldCertificate'],
  protection: ['start', 'stop', 'pause', 'allPrograms', 'reclaim', 'cleanLeftovers'],
  sites: ['add', 'update', 'remove', 'restore', 'import', 'export', 'check', 'follow', 'diagnose'],
  traffic: ['forSite', 'block', 'unblock'],
  services: ['add', 'remove'],
  allowlist: ['set'],
  upstreams: ['add', 'remove', 'test'],
  schedules: ['add', 'update', 'remove'],
  settings: ['patch', 'reset'],
  certificate: ['install', 'remove', 'renew', 'reveal'],
  dns: ['test', 'clearCache'],
  lists: ['update', 'toggle', 'add', 'remove'],
  alerts: ['acknowledge'],
  report: ['summary', 'clear'],
  logs: ['recent', 'clear', 'reveal'],
};

const EVENTS = ['status', 'config', 'traffic', 'log', 'health', 'lists'];

const api = Object.fromEntries(Object.entries(CALLS).map(([group, names]) => [
  group,
  Object.fromEntries(names.map((name) => [name, (...args) => ipcRenderer.invoke(`${group}:${name}`, ...args)])),
]));

/** Olayı dinler; dönen işlev dinlemeyi bırakır. */
api.on = (event, callback) => {
  if (!EVENTS.includes(event)) throw new Error(`Unknown event: ${event}`);
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(`event:${event}`, handler);
  return () => ipcRenderer.removeListener(`event:${event}`, handler);
};

contextBridge.exposeInMainWorld('bridge', api);
