'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Resolve the userData directory for local SuperBox v2 settings & caches.
 * Falls back cleanly when torrent modules run outside Electron (unit/CLI tests).
 */
function getUserDataDir() {
  if (process.env.SB_USER_DATA) return path.resolve(process.env.SB_USER_DATA);
  try {
    const electron = require('electron');
    if (electron && electron.app && typeof electron.app.getPath === 'function') {
      return electron.app.getPath('userData');
    }
  } catch (e) {}
  return path.join(os.homedir(), '.superbox');
}

function configPath() {
  return path.join(getUserDataDir(), 'superbox-v2-config.json');
}

function defaultConfig() {
  return {
    debrid: {
      realDebridKey: '',
      allDebridKey: '',
      torBoxKey: ''
    },
    torznab: {
      url: '',
      apiKey: ''
    }
  };
}

let cachedCfg = null;

function readConfig() {
  if (cachedCfg) return cachedCfg;
  const def = defaultConfig();
  try {
    const fp = configPath();
    if (fs.existsSync(fp)) {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (raw && typeof raw === 'object') {
        const d = raw.debrid && typeof raw.debrid === 'object' ? raw.debrid : {};
        const tz = raw.torznab && typeof raw.torznab === 'object' ? raw.torznab : {};
        def.debrid.realDebridKey = String(d.realDebridKey || '').trim();
        def.debrid.allDebridKey = String(d.allDebridKey || '').trim();
        def.debrid.torBoxKey = String(d.torBoxKey || '').trim();
        def.torznab.url = String(tz.url || '').trim().replace(/\/+$/, '');
        def.torznab.apiKey = String(tz.apiKey || '').trim();
      }
    }
  } catch (e) {}
  cachedCfg = def;
  return cachedCfg;
}

function writeConfig(nextCfg) {
  const fp = configPath();
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(nextCfg, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
  cachedCfg = nextCfg;
  return cachedCfg;
}

/**
 * Returns non-secret status summary for UI settings rendering.
 * Never returns raw API keys to the renderer process.
 */
function getPublicSummary() {
  const cfg = readConfig();
  return {
    realDebridConfigured: Boolean(cfg.debrid.realDebridKey),
    allDebridConfigured: Boolean(cfg.debrid.allDebridKey),
    torBoxConfigured: Boolean(cfg.debrid.torBoxKey),
    torznabConfigured: Boolean(cfg.torznab.url && cfg.torznab.apiKey),
    torznabUrl: cfg.torznab.url || ''
  };
}

function getInternalConfig() {
  return readConfig();
}

/**
 * Merge partial settings patch from Settings UI.
 * Passing undefined preserves existing key; passing '' clears it explicitly.
 */
function updateConfig(patch) {
  const cur = readConfig();
  const next = {
    debrid: Object.assign({}, cur.debrid),
    torznab: Object.assign({}, cur.torznab)
  };
  if (patch && typeof patch === 'object') {
    const d = patch.debrid && typeof patch.debrid === 'object' ? patch.debrid : patch;
    if (d.realDebridKey !== undefined) next.debrid.realDebridKey = String(d.realDebridKey || '').trim();
    if (d.allDebridKey !== undefined) next.debrid.allDebridKey = String(d.allDebridKey || '').trim();
    if (d.torBoxKey !== undefined) next.debrid.torBoxKey = String(d.torBoxKey || '').trim();
    const tz = patch.torznab && typeof patch.torznab === 'object' ? patch.torznab : patch;
    if (tz.torznabUrl !== undefined || tz.url !== undefined) {
      const rawUrl = String((tz.torznabUrl !== undefined ? tz.torznabUrl : tz.url) || '').trim().replace(/\/+$/, '');
      next.torznab.url = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
    }
    if (tz.torznabApiKey !== undefined || tz.torznabKey !== undefined || tz.apiKey !== undefined) {
      const rawKey = tz.torznabApiKey !== undefined ? tz.torznabApiKey : (tz.torznabKey !== undefined ? tz.torznabKey : tz.apiKey);
      next.torznab.apiKey = String(rawKey || '').trim();
    }
  }
  writeConfig(next);
  return getPublicSummary();
}

function resetCacheForTest() {
  cachedCfg = null;
}

module.exports = {
  getUserDataDir,
  getPublicSummary,
  getInternalConfig,
  updateConfig,
  resetCacheForTest
};
