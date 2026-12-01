'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult, parseSizeBytes } = require('../normalize');

function parseTorrentioMeta(stream) {
  const txt = String((stream && (stream.title || stream.description)) || '');
  const lines = txt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const titleLine = lines[0] || String((stream && stream.name) || '');
  const seedMatch = txt.match(/👤\s*(\d+)/);
  const sizeMatch = txt.match(/💾\s*([\d.,]+\s*[KMGT]?i?B)/i);
  const srcMatch = txt.match(/⚙️\s*([^\r\n]+)/);
  return {
    title: titleLine,
    seeders: seedMatch ? Number(seedMatch[1]) || 0 : 0,
    sizeBytes: sizeMatch ? parseSizeBytes(sizeMatch[1]) : 0,
    upstream: srcMatch ? srcMatch[1].trim() : ''
  };
}

module.exports = {
  id: 'torrentio',
  name: 'Torrentio',
  isEnabled(ctx) {
    return Boolean(ctx && ctx.imdbId);
  },
  async search(_q, ctx) {
    const o = ctx || {};
    const imdbId = String(o.imdbId || '').trim().toLowerCase();
    if (!/^tt\d{7,}$/i.test(imdbId)) return [];
    const isSeries = o.type === 'tv' || o.type === 'series' || o.type === 'anime' || (o.season != null && o.episode != null);
    const stremioType = isSeries ? 'series' : 'movie';
    const stremioId = isSeries
      ? `${imdbId}:${Number(o.season) || 1}:${Number(o.episode) || 1}`
      : imdbId;

    const url = `https://torrentio.strem.fun/stream/${stremioType}/${encodeURIComponent(stremioId)}.json`;
    const data = await adapterFetchJson(url, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl });
    const streams = Array.isArray(data && data.streams) ? data.streams : [];
    const out = [];
    for (const s of streams) {
      if (!s || !s.infoHash) continue;
      const meta = parseTorrentioMeta(s);
      const norm = normalizeResult({
        infohash: s.infoHash,
        title: meta.title || `${imdbId} ${s.name || ''}`.trim(),
        sizeBytes: meta.sizeBytes,
        seeders: meta.seeders,
        leechers: 0,
        imdbId,
        season: isSeries ? (Number(o.season) || 1) : null,
        episode: isSeries ? (Number(o.episode) || 1) : null,
        fileIdx: s.fileIdx != null ? Number(s.fileIdx) : null,
        source: 'Torrentio',
        trackers: Array.isArray(s.sources) ? s.sources.filter((x) => String(x).startsWith('tracker:')).map((x) => x.slice(8)) : []
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
