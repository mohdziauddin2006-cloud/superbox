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

function normAlphaNumTokens(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

const SEQUEL_NUM_RE = /^(?:[2-9]|1[0-9]|ii|iii|iv|v|vi|vii|viii|ix|x)$/;
const PART_WORD_RE = /^(?:part|pt|chapter|vol|volume)$/;

function queryHasTrailingSequel(cleanQuery) {
  const toks = normAlphaNumTokens(cleanQuery);
  if (!toks.length) return false;
  const last = toks[toks.length - 1];
  if (SEQUEL_NUM_RE.test(last)) return true;
  if (toks.length >= 2 && PART_WORD_RE.test(toks[toks.length - 2]) && /^(?:[1-9]|1[0-9]|i|ii|iii|iv|v|vi|vii|viii|ix|x)$/.test(last)) {
    return true;
  }
  return false;
}

function isSequelMismatch(query, itemTitle) {
  if (!query || !itemTitle) return false;
  const cleanQ = String(query).replace(/\b(?:19|20)\d{2}\b/g, ' ').trim();
  if (!cleanQ || queryHasTrailingSequel(cleanQ)) return false;

  const qToks = normAlphaNumTokens(cleanQ);
  const tToks = normAlphaNumTokens(itemTitle);
  if (!qToks.length || tToks.length <= qToks.length) return false;

  for (let i = 0; i <= tToks.length - qToks.length; i++) {
    let match = true;
    for (let j = 0; j < qToks.length; j++) {
      if (tToks[i + j] !== qToks[j]) { match = false; break; }
    }
    if (!match) continue;
    const next = tToks[i + qToks.length];
    const next2 = tToks[i + qToks.length + 1];
    if (!next) continue;
    if (SEQUEL_NUM_RE.test(next)) {
      // Ignore audio channel notations like "5 1", "7 1", "2 0"
      if ((next === '5' || next === '7') && next2 === '1') continue;
      if (next === '2' && next2 === '0') continue;
      return true;
    }
    if (PART_WORD_RE.test(next) && next2 && SEQUEL_NUM_RE.test(next2)) {
      return true;
    }
  }
  return false;
}

function extractTitleYears(item) {
  const years = [];
  if (item && item.year && /^\d{4}$/.test(String(item.year))) {
    years.push(Number(item.year));
  }
  const str = String((item && item.title) || '');
  const re = /(?:^|[^0-9])((?:19|20)\d{2})(?=[^0-9]|$)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2099 && !years.includes(y)) years.push(y);
  }
  return years;
}

function evaluateMatchFlags(item, opts) {
  const o = opts || {};
  const isMovie = o.type === 'movie';
  const sequelMismatch = isMovie && o.query ? isSequelMismatch(o.query, item.title) : false;
  let yearMismatch = false;
  let yearDelta = null;
  const targetYear = Number(o.year);
  if (isMovie && isFinite(targetYear) && targetYear >= 1900 && targetYear <= 2099) {
    const years = extractTitleYears(item);
    if (years.length) {
      let best = Infinity;
      for (const y of years) {
        const d = Math.abs(y - targetYear);
        if (d < best) best = d;
      }
      yearDelta = best;
      if (best > 1) yearMismatch = true;
    }
  }
  return { sequelMismatch, yearMismatch, yearDelta };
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
    const cleanQ = String(o.query).replace(/\b(?:19|20)\d{2}\b/g, ' ').trim() || o.query;
    const toks = queryTokens(cleanQ);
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

  const flags = evaluateMatchFlags(item, o);
  if (flags.sequelMismatch) score -= 900;
  if (flags.yearMismatch) score -= 550;
  else if (flags.yearDelta === 0) score += 140;
  else if (flags.yearDelta === 1) score += 50;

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

  const scored = deduped.map((it) => {
    const flags = evaluateMatchFlags(it, o);
    return {
      item: it,
      score: scoreResult(it, o),
      sequelMismatch: flags.sequelMismatch,
      yearMismatch: flags.yearMismatch
    };
  });

  const hasExactClean = scored.some((x) => !x.sequelMismatch && !x.yearMismatch);
  const hasNonSequel = scored.some((x) => !x.sequelMismatch);

  scored.sort((a, b) => {
    if (hasExactClean) {
      const aClean = !a.sequelMismatch && !a.yearMismatch ? 0 : 1;
      const bClean = !b.sequelMismatch && !b.yearMismatch ? 0 : 1;
      if (aClean !== bClean) return aClean - bClean;
    } else if (hasNonSequel) {
      const aSeq = a.sequelMismatch ? 1 : 0;
      const bSeq = b.sequelMismatch ? 1 : 0;
      if (aSeq !== bSeq) return aSeq - bSeq;
    }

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
  rankResults,
  isSequelMismatch
};
