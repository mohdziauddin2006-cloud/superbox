'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult } = require('../normalize');

module.exports = {
  id: 'eztv',
  name: 'EZTV',
  isEnabled(ctx) {
    const o = ctx || {};
    const t = String(o.type || '').toLowerCase();
    return Boolean(o.imdbId) && t !== 'movie';
  },
  async search(_q, ctx) {
    const o = ctx || {};
    const numImdb = String(o.imdbId || '').replace(/^tt/i, '').trim();
    if (!/^\d+$/.test(numImdb)) return [];
    const url = `https://eztv.re/api/get-torrents?imdb_id=${encodeURIComponent(numImdb)}&limit=100`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    const rows = Array.isArray(data && data.torrents) ? data.torrents : [];
    const wantS = o.season != null ? Number(o.season) : null;
    const wantE = o.episode != null ? Number(o.episode) : null;

    const out = [];
    for (const r of rows) {
      if (!r || !r.hash) continue;
      const s = r.season != null && Number(r.season) > 0 ? Number(r.season) : null;
      const e = r.episode != null && Number(r.episode) > 0 ? Number(r.episode) : null;
      if (wantS != null && wantE != null && s != null && e != null && (s !== wantS || e !== wantE)) {
        continue;
      }
      const norm = normalizeResult({
        infohash: r.hash,
        magnet: r.magnet_url || '',
        torrentUrl: r.torrent_url || '',
        title: r.title || r.filename,
        sizeBytes: Number(r.size_bytes) || 0,
        seeders: Number(r.seeds) || 0,
        leechers: Number(r.peers) || 0,
        imdbId: o.imdbId || '',
        season: s,
        episode: e,
        source: 'EZTV'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
