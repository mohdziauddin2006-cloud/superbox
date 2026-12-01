'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

function catForType(type) {
  if (type === 'movie') return '207';
  if (type === 'tv' || type === 'series') return '208';
  if (type === 'anime') return '205';
  return '200';
}

module.exports = {
  id: 'apibay',
  name: 'ApiBay',
  isEnabled() { return true; },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || o.imdbId || '').trim();
    if (!query) return [];
    const cat = catForType(o.type);
    const url = `https://apibay.org/q.php?q=${encodeURIComponent(query)}&cat=${cat}`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    if (!Array.isArray(data)) return [];
    const out = [];
    for (const row of data) {
      if (!row || !row.info_hash || /^0+$/.test(String(row.info_hash))) continue;
      const norm = normalizeResult({
        infohash: row.info_hash,
        title: row.name,
        sizeBytes: Number(row.size) || 0,
        seeders: Number(row.seeders) || 0,
        leechers: Number(row.leechers) || 0,
        imdbId: row.imdb || o.imdbId || '',
        source: 'ApiBay'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
