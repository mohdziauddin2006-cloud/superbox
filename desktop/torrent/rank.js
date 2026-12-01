'use strict';

const QUALITY_WEIGHT = {
  '2160p': 45,
  '1080p': 38,
  '720p': 24,
  '480p': 10,
  'SD': 4,
  'Unknown': 0
};

const SOURCE_TRUST = {
  'Torrentio': 22,
  'YTS': 20,
  'EZTV': 20,
  'Nyaa': 20,
  'Archive.org': 18,
  'Torznab': 18,
  'Torrents-CSV': 15,
  'Knaben': 14,
  'ApiBay': 13,
  'Bitsearch': 10
};

const LOW_CAM_RE = /\b(?:cam|camrip|hdcam|ts|hdts|telesync|telecine|tc|scr|screener|workprint)\b/i;

function dedupeResults(items) {
  const byHash = new Map();
  for (const item of items || []) {
    if (!item || !item.infohash) continue;
    const key = String(item.infohash).toLowerCase();
    const prev = byHash.get(key);
    if (!prev) {
      byHash.set(key, Object.assign({}, item, { infohash: key }));
      continue;
    }
    const pick = item.seeders > prev.seeders ? Object.assign({}, item) : Object.assign({}, prev);
    const other = item.seeders > prev.seeders ? prev : item;
    if (!pick.imdbId && other.imdbId) pick.imdbId = other.imdbId;
    if (!pick.torrentUrl && other.torrentUrl) pick.torrentUrl = other.torrentUrl;
    if (pick.fileIdx == null && other.fileIdx != null) pick.fileIdx = other.fileIdx;
    if (pick.season == null && other.season != null) pick.season = other.season;
    if (pick.episode == null && other.episode != null) pick.episode = other.episode;
    if ((!pick.sizeBytes || pick.sizeBytes <= 0) && other.sizeBytes > 0) pick.sizeBytes = other.sizeBytes;
    if (pick.quality === 'Unknown' && other.quality !== 'Unknown') pick.quality = other.quality;
    if (!pick.codec && other.codec) pick.codec = other.codec;
    byHash.set(key, pick);
  }
  return Array.from(byHash.values());
}

function queryTokens(q) {
  return String(q || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function scoreResult(item, opts) {
  const o = opts || {};
  const titleLow = String(item.title || '').toLowerCase();
  let score = 0;

  // Seeders dominate ordering, with smooth log boost + direct seeder tiebreak
  if (item.seeders > 0) {
    score += 400 + Math.log10(item.seeders + 1) * 180 + Math.min(item.seeders, 5000) * 0.02;
  }

  // Quality tier
  score += QUALITY_WEIGHT[item.quality] || 0;

  // Source trust
  score += SOURCE_TRUST[item.source] || 8;

  // Size sanity for feature films (penalize suspicious sub-300 MB files)
  if (o.type === 'movie' && item.sizeBytes > 0 && item.sizeBytes < 300 * 1024 * 1024) {
    score -= 260;
  }

  // Penalize CAM / TS unless nothing better exists
  if (LOW_CAM_RE.test(item.title)) {
    score -= 360;
  }

  // Title/year relevance checks
  if (o.query) {
    const toks = queryTokens(o.query);
    if (toks.length) {
      let hits = 0;
      for (const t of toks) {
        if (titleLow.includes(t)) hits++;
      }
      const ratio = hits / toks.length;
      if (ratio === 0) score -= 180;
      else score += Math.round(ratio * 60);
    }
  }

  // Episode matching boost/penalty for TV/anime queries
  if (o.season != null && o.episode != null) {
    const s = Number(o.season);
    const e = Number(o.episode);
    if (item.season === s && item.episode === e) score += 90;
    else if (item.season != null && item.episode != null && (item.season !== s || item.episode !== e)) score -= 160;
  }

  return score;
}

function qualityOrder(q) {
  if (q === '2160p') return 4;
  if (q === '1080p') return 3;
  if (q === '720p') return 2;
  if (q === '480p') return 1;
  return 0;
}

function rankResults(items, opts) {
  const o = opts || {};
  const deduped = dedupeResults(items);
  const sortMode = o.sort || 'seeders';
  const limit = Math.max(1, Math.min(100, Number(o.limit) || 30));

  const scored = deduped.map((it) => ({
    item: it,
    score: scoreResult(it, o)
  }));

  scored.sort((a, b) => {
    if (sortMode === 'quality') {
      const qDiff = qualityOrder(b.item.quality) - qualityOrder(a.item.quality);
      if (qDiff !== 0) return qDiff;
      if (b.item.seeders !== a.item.seeders) return b.item.seeders - a.item.seeders;
    } else if (sortMode === 'size') {
      if (b.item.sizeBytes !== a.item.sizeBytes) return b.item.sizeBytes - a.item.sizeBytes;
      if (b.item.seeders !== a.item.seeders) return b.item.seeders - a.item.seeders;
    } else {
      // Default ranking: score incorporates seeders desc -> quality -> source trust -> sanity
      if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
      if (b.item.seeders !== a.item.seeders) return b.item.seeders - a.item.seeders;
    }
    return qualityOrder(b.item.quality) - qualityOrder(a.item.quality);
  });

  return scored.slice(0, limit).map((x) => x.item);
}

module.exports = {
  dedupeResults,
  scoreResult,
  rankResults
};
