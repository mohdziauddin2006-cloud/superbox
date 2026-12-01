'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

module.exports = {
  id: 'bitsearch',
  name: 'Bitsearch',
  isEnabled() { return true; },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || '').trim();
    if (!query) return [];
    const url = `https://bitsearch.to/api/v1/search?q=${encodeURIComponent(query)}&limit=100&sort=seeders`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    const rows = Array.isArray(data && data.results) ? data.results
      : (Array.isArray(data && data.data) ? data.data : (Array.isArray(data) ? data : []));
    const out = [];
    for (const r of rows) {
      if (!r) continue;
      const norm = normalizeResult({
        infohash: r.infohash || r.info_hash || r.hash || '',
        magnet: r.magnet || '',
        title: r.title || r.name,
        sizeBytes: r.size || r.sizeBytes || 0,
        seeders: Number(r.seeders) || 0,
        leechers: Number(r.leechers) || 0,
        imdbId: o.imdbId || '',
        source: 'Bitsearch'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
