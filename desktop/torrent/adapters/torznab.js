'use strict';

const { adapterFetch, adapterFetchJson, xmlTagValue } = require('./index');
const { normalizeResult } = require('../normalize');
const { getInternalConfig } = require('../config');

function getTorznabConfig(ctx) {
  const o = ctx || {};
  if (o.torznab && o.torznab.url && o.torznab.apiKey) return o.torznab;
  const cfg = getInternalConfig();
  const url = String(process.env.PROWLARR_URL || (cfg.torznab && cfg.torznab.url) || '').trim().replace(/\/+$/, '');
  const apiKey = String(process.env.PROWLARR_API_KEY || (cfg.torznab && cfg.torznab.apiKey) || '').trim();
  return { url, apiKey };
}

function parseTorznabXml(xml, imdbId) {
  const items = String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const out = [];
  for (const block of items) {
    const title = xmlTagValue(block, 'title');
    const link = xmlTagValue(block, 'link');
    const sizeAttr = block.match(/<torznab:attr[^>]+name=["']size["'][^>]+value=["'](\d+)["']/i);
    const seedAttr = block.match(/<torznab:attr[^>]+name=["']seeders["'][^>]+value=["'](\d+)["']/i);
    const peerAttr = block.match(/<torznab:attr[^>]+name=["']peers["'][^>]+value=["'](\d+)["']/i);
    const hashAttr = block.match(/<torznab:attr[^>]+name=["']infohash["'][^>]+value=["']([a-fA-F0-9]{40})["']/i);
    const magAttr = block.match(/<torznab:attr[^>]+name=["']magneturl["'][^>]+value=["']([^"']+)["']/i);
    const magnet = magAttr ? magAttr[1] : (/^magnet:/i.test(link) ? link : '');
    const norm = normalizeResult({
      infohash: hashAttr ? hashAttr[1] : '',
      magnet,
      torrentUrl: !/^magnet:/i.test(link) ? link : '',
      title,
      sizeBytes: sizeAttr ? Number(sizeAttr[1]) : Number(xmlTagValue(block, 'size')) || 0,
      seeders: seedAttr ? Number(seedAttr[1]) : 0,
      leechers: peerAttr ? Number(peerAttr[1]) : 0,
      imdbId: imdbId || '',
      source: 'Torznab'
    });
    if (norm) out.push(norm);
  }
  return out;
}

module.exports = {
  id: 'torznab',
  name: 'Torznab',
  isEnabled(ctx) {
    const c = getTorznabConfig(ctx);
    return Boolean(c.url && c.apiKey && /^https?:\/\//i.test(c.url));
  },
  async search(q, ctx) {
    const o = ctx || {};
    const c = getTorznabConfig(o);
    if (!c.url || !c.apiKey) return [];
    const query = String(q || '').trim();
    if (!query) return [];

    // Try Prowlarr API v1 JSON first if URL doesn't already end with /api
    if (!/\/api(?:\b|\/)/i.test(c.url)) {
      try {
        const pUrl = `${c.url}/api/v1/search?query=${encodeURIComponent(query)}&type=search`;
        const data = await adapterFetchJson(pUrl, {
          headers: { 'X-Api-Key': c.apiKey },
          timeoutMs: o.timeoutMs,
          fetchImpl: o.fetchImpl
        });
        if (Array.isArray(data)) {
          return data.map((r) => normalizeResult({
            infohash: r.infoHash || '',
            magnet: r.magnetUrl || '',
            torrentUrl: r.downloadUrl || '',
            title: r.title,
            sizeBytes: Number(r.size) || 0,
            seeders: Number(r.seeders) || 0,
            leechers: Number(r.leechers) || 0,
            imdbId: r.imdbId ? ('tt' + String(r.imdbId).replace(/^tt/i, '')) : (o.imdbId || ''),
            source: 'Torznab'
          })).filter(Boolean);
        }
      } catch (e) {}
    }

    const sep = c.url.includes('?') ? '&' : (/\/api$/i.test(c.url) ? '?' : '/api?');
    const tzUrl = `${c.url}${sep}t=search&apikey=${encodeURIComponent(c.apiKey)}&q=${encodeURIComponent(query)}`;
    const xml = await adapterFetch(tzUrl, {
      accept: 'application/xml, text/xml, application/rss+xml',
      timeoutMs: o.timeoutMs,
      fetchImpl: o.fetchImpl
    });
    return parseTorznabXml(xml, o.imdbId);
  }
};
