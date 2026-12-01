'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

module.exports = {
  id: 'yts',
  name: 'YTS',
  isEnabled(ctx) {
    const t = String((ctx && ctx.type) || '').toLowerCase();
    return t !== 'tv' && t !== 'series' && t !== 'anime';
  },
  async search(q, ctx) {
    const o = ctx || {};
    const term = String(o.imdbId || q || '').trim();
    if (!term) return [];
    const url = `https://yts.mx/api/v2/list_movies.json?query_term=${encodeURIComponent(term)}&limit=20&sort_by=seeds`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    const movies = (data && data.data && Array.isArray(data.data.movies)) ? data.data.movies : [];
    const out = [];
    for (const m of movies) {
      if (!m || !Array.isArray(m.torrents)) continue;
      for (const tr of m.torrents) {
        const label = `${m.title_long || m.title} [${tr.quality || ''}] [${tr.type || 'WEB'}] [${tr.video_codec || 'x264'}] [YTS]`.replace(/\s+/g, ' ').trim();
        const norm = normalizeResult({
          infohash: tr.hash,
          title: label,
          sizeBytes: Number(tr.size_bytes) || tr.size || 0,
          seeders: Number(tr.seeds) || 0,
          leechers: Number(tr.peers) || 0,
          quality: tr.quality,
          codec: tr.video_codec,
          imdbId: m.imdb_code || o.imdbId || '',
          torrentUrl: tr.url || '',
          source: 'YTS'
        });
        if (norm) out.push(norm);
      }
    }
    return out;
  }
};
