'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

module.exports = {
  id: 'torrents-csv',
  name: 'Torrents-CSV',
  isEnabled() { return true; },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || '').trim();
    if (!query) return [];
    const url = `https://torrents-csv.com/service/search?q=${encodeURIComponent(query)}&size=100`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    const rows = Array.isArray(data && data.torrents) ? data.torrents : [];
    const out = [];
    for (const r of rows) {
      if (!r) continue;
      const norm = normalizeResult({
        infohash: r.infohash,
        title: r.name,
        sizeBytes: Number(r.size_bytes) || 0,
        seeders: Number(r.seeders) || 0,
        leechers: Number(r.leechers) || 0,
        imdbId: o.imdbId || '',
        source: 'Torrents-CSV'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
