'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

function categoriesFor(type) {
  if (type === 'movie') return [3000000];
  if (type === 'tv' || type === 'series') return [2000000];
  if (type === 'anime') return [6000000];
  return [2000000, 3000000, 6000000];
}

module.exports = {
  id: 'knaben',
  name: 'Knaben',
  isEnabled() { return true; },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || '').trim();
    if (!query) return [];
    const payload = {
      query,
      search_field: 'title',
      categories: categoriesFor(o.type),
      size: 100,
      order_by: 'seeders',
      order_direction: 'desc',
      hide_unsafe: true,
      hide_xxx: true
    };
    const data = await adapterFetchJson('https://api.knaben.org/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: o.timeoutMs,
      fetchImpl: o.fetchImpl
    });
    const hits = Array.isArray(data && data.hits) ? data.hits : [];
    const out = [];
    for (const h of hits) {
      if (!h) continue;
      const norm = normalizeResult({
        infohash: h.hash || '',
        magnet: h.magnetUrl || '',
        torrentUrl: h.magnetLink || '',
        title: h.title,
        sizeBytes: Number(h.bytes) || 0,
        seeders: Number(h.seeders) || 0,
        leechers: Number(h.peers) || 0,
        imdbId: o.imdbId || '',
        source: 'Knaben'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
