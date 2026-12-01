'use strict';

const { adapterFetchJson } = require('./index');
const { normalizeResult, normalizeInfohash } = require('../normalize');

module.exports = {
  id: 'archive',
  name: 'Archive.org',
  isEnabled() { return true; },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || '').trim();
    if (!query) return [];
    const searchQ = `(${query}) AND mediatype:(movies)`;
    const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(searchQ)}&fl[]=identifier,title,year,item_size&sort[]=downloads+desc&rows=12&output=json`;
    const data = await adapterFetchJson(url, { timeoutMs: Math.min(4500, o.timeoutMs || 4500), fetchImpl: o.fetchImpl });
    const docs = (data && data.response && Array.isArray(data.response.docs)) ? data.response.docs : [];
    if (!docs.length) return [];

    // Resolve up to 5 top archive.org identifiers concurrently for btih / .torrent files
    const top = docs.slice(0, 5);
    const resolved = await Promise.allSettled(top.map(async (doc) => {
      if (!doc || !doc.identifier) return null;
      const metaUrl = `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`;
      const meta = await adapterFetchJson(metaUrl, { timeoutMs: 3500, fetchImpl: o.fetchImpl });
      const files = Array.isArray(meta && meta.files) ? meta.files : [];
      const torrentFile = files.find((f) => f && /\.torrent$/i.test(String(f.name || '')));
      if (!torrentFile) return null;

      let btih = normalizeInfohash((meta && meta.metadata && meta.metadata.btih) || torrentFile.btih || '');
      const videoFile = files
        .filter((f) => f && /\.(?:mp4|mkv|webm|ogv|avi|m4v)$/i.test(String(f.name || '')) && Number(f.size) > 0)
        .sort((a, b) => Number(b.size || 0) - Number(a.size || 0))[0];

      // Archive.org metadata omits btih on some items; keep deterministic 40-hex fallback if sha1 exists?
      // Never fabricate an infohash: if btih is absent, synthesize via torrentUrl only when btih present or fetch torrent infohash
      if (!btih) {
        const md5orSha = String(torrentFile.sha1 || '');
        if (!md5orSha) return null;
        // Skip items without a valid btih so we never register an unreachable fake infohash
        return null;
      }

      const torrentUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${encodeURIComponent(torrentFile.name)}`;
      const title = `${doc.title || doc.identifier}${doc.year ? ' (' + doc.year + ')' : ''} [Archive.org]`;
      return normalizeResult({
        infohash: btih,
        title,
        sizeBytes: Number(videoFile && videoFile.size) || Number(doc.item_size) || 0,
        seeders: 15, // Archive.org WebSeeds + swarm are reliably available
        leechers: 1,
        torrentUrl,
        source: 'Archive.org'
      });
    }));

    return resolved
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  }
};
