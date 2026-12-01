'use strict';

const { adapterFetch, xmlTagValue } = require('./index');
const { normalizeResult } = require('../normalize');

module.exports = {
  id: 'nyaa',
  name: 'Nyaa',
  isEnabled(ctx) {
    const t = String((ctx && ctx.type) || '').toLowerCase();
    return !t || t === 'all' || t === 'anime' || t === 'tv' || t === 'series';
  },
  async search(q, ctx) {
    const o = ctx || {};
    const query = String(q || '').trim();
    if (!query) return [];
    const url = `https://nyaa.si/?page=rss&q=${encodeURIComponent(query)}&c=1_2&f=0`;
    const xml = await adapterFetch(url, {
      accept: 'application/rss+xml, application/xml, text/xml',
      timeoutMs: o.timeoutMs,
      fetchImpl: o.fetchImpl
    });
    const items = String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
    const out = [];
    for (const block of items) {
      const title = xmlTagValue(block, 'title');
      const infohash = xmlTagValue(block, 'infoHash');
      const seeders = Number(xmlTagValue(block, 'seeders')) || 0;
      const leechers = Number(xmlTagValue(block, 'leechers')) || 0;
      const size = xmlTagValue(block, 'size');
      const link = xmlTagValue(block, 'link');
      const norm = normalizeResult({
        infohash,
        title,
        sizeBytes: size,
        seeders,
        leechers,
        imdbId: o.imdbId || '',
        torrentUrl: /\.torrent/i.test(link) ? link : '',
        source: 'Nyaa'
      });
      if (norm) out.push(norm);
    }
    return out;
  }
};
