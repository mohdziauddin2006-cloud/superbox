'use strict';

const tmdbClient = require('../tmdb-client');
const { getAllAdapters, runAdapterWithTelemetry } = require('./adapters');
const { rankResults } = require('./rank');
const { extractImdbId } = require('./normalize');
const cache = require('./cache');

const TMDB_KEY = '3104601db7b49ab8140edd482412445a';

async function resolveImdbFromTitle(q, type, tmdbId) {
  try {
    const cleanQ = String(q || '').replace(/\bS\d{1,2}E\d{1,4}\b/ig, '').replace(/\b(19|20)\d{2}\b/, '').trim();
    const directImdb = extractImdbId(q);
    if (directImdb) return { imdbId: directImdb, resolvedTitle: '' };

    let id = tmdbId && /^\d+$/.test(String(tmdbId)) ? String(tmdbId) : '';
    let mt = (type === 'tv' || type === 'series' || type === 'anime') ? 'tv' : 'movie';

    if (!id && cleanQ) {
      const searchUrl = `https://api.themoviedb.org/3/search/multi?api_key=${TMDB_KEY}&include_adult=false&query=${encodeURIComponent(cleanQ)}`;
      const sr = await tmdbClient.tmdbJson(searchUrl, { timeoutMs: 2200, retries: 0, allowFallback: false });
      if (sr && sr.ok) {
        const parsed = JSON.parse(sr.body.toString('utf8'));
        const hit = (parsed.results || []).find((x) => x && (x.media_type === 'movie' || x.media_type === 'tv'));
        if (hit) {
          id = String(hit.id);
          mt = hit.media_type;
        }
      }
    }

    if (!id) return { imdbId: '', resolvedTitle: '' };
    const extUrl = `https://api.themoviedb.org/3/${mt}/${id}/external_ids?api_key=${TMDB_KEY}`;
    const er = await tmdbClient.tmdbJson(extUrl, { timeoutMs: 2000, retries: 0, allowFallback: false });
    if (er && er.ok) {
      const ext = JSON.parse(er.body.toString('utf8'));
      const imdb = extractImdbId(ext && ext.imdb_id);
      if (imdb) return { imdbId: imdb, resolvedTitle: cleanQ };
    }
  } catch (e) {}
  return { imdbId: '', resolvedTitle: '' };
}

function buildQueryVariants(q, opts) {
  const raw = String(q || '').trim();
  const s = opts.season != null ? Number(opts.season) : null;
  const e = opts.episode != null ? Number(opts.episode) : null;
  if (s != null && e != null && !/\bS\d{1,2}E\d{1,4}\b/i.test(raw)) {
    const tag = `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
    return `${raw} ${tag}`.trim();
  }
  return raw;
}

async function searchTorrents(params) {
  const p = params || {};
  const rawQ = String(p.q || '').trim();
  const type = String(p.type || 'all').toLowerCase();
  const year = p.year != null && /^\d{4}$/.test(String(p.year).trim()) ? Number(String(p.year).trim()) : null;
  const season = p.season != null && p.season !== '' ? Number(p.season) : null;
  const episode = p.episode != null && p.episode !== '' ? Number(p.episode) : null;
  const sort = String(p.sort || 'seeders').toLowerCase();
  const sourceFilter = String(p.source || '').trim().toLowerCase();
  let imdbId = extractImdbId(p.imdbId) || extractImdbId(rawQ);

  if (!rawQ && !imdbId) {
    return { ok: false, error: 'Missing query or imdbId', results: [], sourcesOk: 0, sourcesTotal: 0, partial: false, sourceStats: [] };
  }

  const hardDeadlineMs = Math.max(1500, Math.min(8500, Number(p.hardTimeoutMs || 8200)));
  const tStart = Date.now();

  // Resolve IMDb ID server-side if plain title was provided (bounded <= 2.2s)
  if (!imdbId && !p.skipImdbResolve && rawQ) {
    const resMeta = await resolveImdbFromTitle(rawQ, type, p.tmdbId);
    if (resMeta.imdbId) imdbId = resMeta.imdbId;
  }

  const cacheKeyParams = { q: rawQ, type, year, imdbId, season, episode };
  if (!p.bypassCache) {
    const hit = cache.get(cacheKeyParams);
    if (hit) {
      let filtered = hit.results;
      if (sourceFilter && sourceFilter !== 'all') {
        filtered = filtered.filter((r) => String(r.source || '').toLowerCase() === sourceFilter);
      }
      if (sort !== 'seeders') {
        filtered = rankResults(filtered, { type, query: rawQ, year, season, episode, sort, limit: 30 });
      }
      return {
        ok: true,
        query: rawQ,
        imdbId: hit.imdbId || imdbId,
        results: filtered,
        sourcesOk: hit.sourcesOk,
        sourcesTotal: hit.sourcesTotal,
        partial: hit.partial,
        sourceStats: hit.sourceStats,
        cached: true
      };
    }
  }

  const remainingMs = Math.max(1500, hardDeadlineMs - (Date.now() - tStart));
  const effectiveQ = buildQueryVariants(rawQ || imdbId, { season, episode });
  const ctx = {
    type,
    imdbId,
    season,
    episode,
    timeoutMs: Math.min(Number(p.timeoutMs || 7000), remainingMs),
    fetchImpl: p.fetchImpl
  };

  const adapters = (p.adapters || getAllAdapters()).filter((a) => !a.isEnabled || a.isEnabled(ctx));
  const partialCollected = new Map();
  let timerId = null;
  const tasks = Promise.allSettled(
    adapters.map((a) =>
      runAdapterWithTelemetry(a, effectiveQ, ctx).then((v) => {
        if (v && a && a.name) partialCollected.set(a.name, v);
        return v;
      })
    )
  );
  await Promise.race([
    tasks,
    new Promise((resolve) => { timerId = setTimeout(resolve, remainingMs); })
  ]);
  if (timerId) clearTimeout(timerId);

  const rawItems = [];
  const sourceStats = [];
  let sourcesOk = 0;

  for (const a of adapters) {
    const v = partialCollected.get(a.name);
    if (v) {
      if (v.ok) sourcesOk++;
      sourceStats.push({ source: v.source, ok: v.ok, count: v.count, ms: v.ms, error: v.error || '' });
      if (Array.isArray(v.items)) rawItems.push(...v.items);
    } else {
      sourceStats.push({ source: a.name, ok: false, count: 0, ms: remainingMs, error: 'deadline_timeout' });
    }
  }

  const ranked = rankResults(rawItems, {
    type,
    query: rawQ,
    year,
    season,
    episode,
    sort: 'seeders',
    limit: 30
  });

  const payload = {
    ok: true,
    query: rawQ,
    imdbId,
    results: ranked,
    sourcesOk,
    sourcesTotal: adapters.length,
    partial: sourcesOk < adapters.length,
    sourceStats,
    cached: false
  };

  cache.set(cacheKeyParams, payload);

  let outResults = ranked;
  if (sourceFilter && sourceFilter !== 'all') {
    outResults = outResults.filter((r) => String(r.source || '').toLowerCase() === sourceFilter);
  }
  if (sort !== 'seeders') {
    outResults = rankResults(outResults, { type, query: rawQ, year, season, episode, sort, limit: 30 });
  }

  return Object.assign({}, payload, { results: outResults });
}

module.exports = {
  searchTorrents,
  resolveImdbFromTitle
};
