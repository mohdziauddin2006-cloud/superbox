package com.superbox.mobile.torrent;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Multi-source concurrent torrent search across 10 public & Torznab adapters
 * with 10-minute LRU cache, TMDB -> IMDb enrichment, and 8.2s deadline budget.
 */
public final class TorrentSearch {

    private static final String TMDB_KEY = "3104601db7b49ab8140edd482412445a";
    private static final long CACHE_TTL_MS = 10L * 60L * 1000L;
    private static final String[] USER_AGENTS = new String[]{
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
    };

    private static final Pattern XML_ITEM_RE = Pattern.compile("<item\\b[\\s\\S]*?</item>", Pattern.CASE_INSENSITIVE);
    private static final Pattern TZ_SIZE_RE = Pattern.compile("<torznab:attr[^>]+name=[\"']size[\"'][^>]+value=[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern TZ_SEED_RE = Pattern.compile("<torznab:attr[^>]+name=[\"']seeders[\"'][^>]+value=[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern TZ_PEER_RE = Pattern.compile("<torznab:attr[^>]+name=[\"']peers[\"'][^>]+value=[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern TZ_HASH_RE = Pattern.compile("<torznab:attr[^>]+name=[\"']infohash[\"'][^>]+value=[\"']([a-fA-F0-9]{40})[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern TZ_MAG_RE = Pattern.compile("<torznab:attr[^>]+name=[\"']magneturl[\"'][^>]+value=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);

    private final TorrentConfig config;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final LinkedHashMap<String, CacheEntry> cache = new LinkedHashMap<>(64, 0.75f, true);
    private int uaIdx = 0;

    private static final class CacheEntry {
        final long at;
        final String imdbId;
        final List<JSONObject> results;
        final int sourcesOk;
        final int sourcesTotal;
        final boolean partial;
        final JSONArray sourceStats;

        CacheEntry(long at, String imdbId, List<JSONObject> results, int sourcesOk, int sourcesTotal, boolean partial, JSONArray sourceStats) {
            this.at = at;
            this.imdbId = imdbId;
            this.results = results;
            this.sourcesOk = sourcesOk;
            this.sourcesTotal = sourcesTotal;
            this.partial = partial;
            this.sourceStats = sourceStats;
        }
    }

    private static final class AdapterResult {
        final String source;
        final boolean ok;
        final long ms;
        final String error;
        final List<JSONObject> items;

        AdapterResult(String source, boolean ok, long ms, String error, List<JSONObject> items) {
            this.source = source;
            this.ok = ok;
            this.ms = ms;
            this.error = error;
            this.items = items;
        }
    }

    public TorrentSearch(TorrentConfig config) {
        this.config = config;
    }

    private synchronized String nextUa() {
        String ua = USER_AGENTS[uaIdx % USER_AGENTS.length];
        uaIdx++;
        return ua;
    }

    public JSONObject search(String rawQ, String type, String yearStr, String imdbIn,
                             String tmdbId, int season, int episode, String sort,
                             String sourceFilter, boolean bypassCache) {
        String q = rawQ == null ? "" : rawQ.trim();
        String normType = (type == null || type.isEmpty()) ? "all" : type.trim().toLowerCase(Locale.US);
        int year = (yearStr != null && yearStr.trim().matches("^\\d{4}$")) ? Integer.parseInt(yearStr.trim()) : -1;
        String imdbId = TorrentNormalize.extractImdbId(imdbIn);
        if (imdbId.isEmpty()) imdbId = TorrentNormalize.extractImdbId(q);

        if (q.isEmpty() && imdbId.isEmpty()) {
            try {
                return new JSONObject().put("ok", false).put("error", "Missing query or imdbId")
                        .put("results", new JSONArray()).put("sourcesOk", 0).put("sourcesTotal", 0)
                        .put("partial", false).put("sourceStats", new JSONArray());
            } catch (Exception e) { return new JSONObject(); }
        }

        long t0 = System.currentTimeMillis();
        if (imdbId.isEmpty() && !q.isEmpty()) {
            imdbId = resolveImdbId(q, normType, tmdbId);
        }

        final String srcFilter = sourceFilter == null ? "" : sourceFilter.trim().toLowerCase(Locale.US);
        final String sortMode = (sort == null || sort.isEmpty()) ? "seeders" : sort.trim().toLowerCase(Locale.US);
        String cacheKey = q.toLowerCase(Locale.US) + "|" + normType + "|" + year + "|" + imdbId + "|" + season + "|" + episode;

        if (!bypassCache) {
            CacheEntry hit;
            synchronized (cache) {
                hit = cache.get(cacheKey);
                if (hit != null && System.currentTimeMillis() - hit.at > CACHE_TTL_MS) {
                    cache.remove(cacheKey);
                    hit = null;
                }
            }
            if (hit != null) {
                return buildReply(q, hit.imdbId, hit.results, hit.sourcesOk, hit.sourcesTotal, hit.partial,
                        hit.sourceStats, true, normType, year, season, episode, sortMode, srcFilter);
            }
        }

        long hardDeadline = 8200L;
        long elapsed = System.currentTimeMillis() - t0;
        long remaining = Math.max(1500L, hardDeadline - elapsed);
        String effectiveQ = buildEffectiveQuery(q.isEmpty() ? imdbId : q, season, episode);
        List<AdapterSpec> adapters = buildAdapters(normType, imdbId, season, episode);

        final Map<String, AdapterResult> partialMap = new ConcurrentHashMap<>();
        List<Callable<AdapterResult>> callables = new ArrayList<>();
        final int tmo = (int) Math.min(7000L, remaining);
        final String fImdb = imdbId;
        final String fEffQ = effectiveQ;
        final String fType = normType;
        final int fSe = season;
        final int fEp = episode;

        for (final AdapterSpec sp : adapters) {
            callables.add(new Callable<AdapterResult>() {
                @Override
                public AdapterResult call() {
                    long s0 = System.currentTimeMillis();
                    try {
                        List<JSONObject> list = sp.run(fEffQ, fType, fImdb, fSe, fEp, tmo);
                        AdapterResult ar = new AdapterResult(sp.name, true, System.currentTimeMillis() - s0, "", list);
                        partialMap.put(sp.name, ar);
                        return ar;
                    } catch (Exception e) {
                        AdapterResult ar = new AdapterResult(sp.name, false, System.currentTimeMillis() - s0,
                                String.valueOf(e.getMessage()), Collections.<JSONObject>emptyList());
                        partialMap.put(sp.name, ar);
                        return ar;
                    }
                }
            });
        }

        try {
            List<Future<AdapterResult>> futures = new ArrayList<>();
            for (Callable<AdapterResult> c : callables) futures.add(pool.submit(c));
            long deadlineAt = System.currentTimeMillis() + remaining;
            for (Future<AdapterResult> f : futures) {
                long left = Math.max(10L, deadlineAt - System.currentTimeMillis());
                try { f.get(left, TimeUnit.MILLISECONDS); } catch (Exception ignored) { f.cancel(true); }
            }
        } catch (Exception ignored) {}

        List<JSONObject> rawItems = new ArrayList<>();
        JSONArray stats = new JSONArray();
        int sourcesOk = 0;
        for (AdapterSpec sp : adapters) {
            AdapterResult ar = partialMap.get(sp.name);
            try {
                if (ar != null) {
                    if (ar.ok) sourcesOk++;
                    stats.put(new JSONObject().put("source", ar.source).put("ok", ar.ok)
                            .put("count", ar.items.size()).put("ms", ar.ms).put("error", ar.error));
                    rawItems.addAll(ar.items);
                } else {
                    stats.put(new JSONObject().put("source", sp.name).put("ok", false)
                            .put("count", 0).put("ms", remaining).put("error", "deadline_timeout"));
                }
            } catch (Exception ignored) {}
        }

        List<JSONObject> ranked = TorrentNormalize.rankResults(rawItems, normType, q, year, season, episode, "seeders", 30);
        boolean partial = sourcesOk < adapters.size();
        synchronized (cache) {
            if (cache.size() >= 64) {
                String eldest = cache.keySet().iterator().next();
                cache.remove(eldest);
            }
            cache.put(cacheKey, new CacheEntry(System.currentTimeMillis(), imdbId, ranked, sourcesOk, adapters.size(), partial, stats));
        }

        return buildReply(q, imdbId, ranked, sourcesOk, adapters.size(), partial, stats,
                false, normType, year, season, episode, sortMode, srcFilter);
    }

    private JSONObject buildReply(String q, String imdbId, List<JSONObject> baseResults,
                                  int sourcesOk, int sourcesTotal, boolean partial, JSONArray stats,
                                  boolean cached, String type, int year, int season, int episode,
                                  String sortMode, String srcFilter) {
        List<JSONObject> outList = new ArrayList<>();
        if (!srcFilter.isEmpty() && !"all".equals(srcFilter)) {
            for (JSONObject r : baseResults) {
                if (srcFilter.equals(r.optString("source", "").toLowerCase(Locale.US))) outList.add(r);
            }
        } else {
            outList.addAll(baseResults);
        }
        if (!"seeders".equals(sortMode)) {
            outList = TorrentNormalize.rankResults(outList, type, q, year, season, episode, sortMode, 30);
        }
        JSONObject j = new JSONObject();
        try {
            j.put("ok", true);
            j.put("query", q);
            j.put("imdbId", imdbId);
            JSONArray arr = new JSONArray();
            for (JSONObject it : outList) arr.put(it);
            j.put("results", arr);
            j.put("sourcesOk", sourcesOk);
            j.put("sourcesTotal", sourcesTotal);
            j.put("partial", partial);
            j.put("sourceStats", stats);
            j.put("cached", cached);
        } catch (Exception ignored) {}
        return j;
    }

    private static String buildEffectiveQuery(String q, int season, int episode) {
        String raw = q == null ? "" : q.trim();
        if (season >= 0 && episode >= 0 && !raw.matches("(?i).*\\bS\\d{1,2}E\\d{1,4}\\b.*")) {
            return (raw + String.format(Locale.US, " S%02dE%02d", season, episode)).trim();
        }
        return raw;
    }

    private String resolveImdbId(String q, String type, String tmdbId) {
        try {
            String cleanQ = q.replaceAll("(?i)\\bS\\d{1,2}E\\d{1,4}\\b", "").replaceAll("\\b(19|20)\\d{2}\\b", "").trim();
            String id = (tmdbId != null && tmdbId.matches("^\\d+$")) ? tmdbId : "";
            String mt = ("tv".equals(type) || "series".equals(type) || "anime".equals(type)) ? "tv" : "movie";
            if (id.isEmpty() && !cleanQ.isEmpty()) {
                String sr = httpText("https://api.themoviedb.org/3/search/multi?api_key=" + TMDB_KEY
                        + "&include_adult=false&query=" + URLEncoder.encode(cleanQ, "UTF-8"), "application/json", 2200);
                JSONArray res = new JSONObject(sr).optJSONArray("results");
                if (res != null) {
                    for (int i = 0; i < res.length(); i++) {
                        JSONObject hit = res.optJSONObject(i);
                        if (hit == null) continue;
                        String mtype = hit.optString("media_type", "");
                        if ("movie".equals(mtype) || "tv".equals(mtype)) {
                            id = String.valueOf(hit.optLong("id", 0));
                            mt = mtype;
                            break;
                        }
                    }
                }
            }
            if (id.isEmpty() || "0".equals(id)) return "";
            String er = httpText("https://api.themoviedb.org/3/" + mt + "/" + id + "/external_ids?api_key=" + TMDB_KEY,
                    "application/json", 2000);
            return TorrentNormalize.extractImdbId(new JSONObject(er).optString("imdb_id", ""));
        } catch (Exception e) {
            return "";
        }
    }

    // ---------------------------------------------------------------- adapters

    private interface AdapterSpecRunner {
        List<JSONObject> run(String q, String type, String imdbId, int season, int episode, int timeoutMs) throws Exception;
    }

    private static final class AdapterSpec {
        final String name;
        final AdapterSpecRunner runner;

        AdapterSpec(String name, AdapterSpecRunner runner) {
            this.name = name;
            this.runner = runner;
        }

        List<JSONObject> run(String q, String type, String imdbId, int season, int episode, int timeoutMs) throws Exception {
            return runner.run(q, type, imdbId, season, episode, timeoutMs);
        }
    }

    private List<AdapterSpec> buildAdapters(String type, String imdbId, int season, int episode) {
        List<AdapterSpec> list = new ArrayList<>();
        list.add(new AdapterSpec("ApiBay", new AdapterSpecRunner() {
            @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                String term = !q.isEmpty() ? q : im;
                if (term.isEmpty()) return Collections.emptyList();
                String cat = "movie".equals(t) ? "207" : (("tv".equals(t) || "series".equals(t)) ? "208" : ("anime".equals(t) ? "205" : "200"));
                JSONArray arr = new JSONArray(httpText("https://apibay.org/q.php?q=" + URLEncoder.encode(term, "UTF-8") + "&cat=" + cat, "application/json", tmo));
                List<JSONObject> out = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject row = arr.optJSONObject(i);
                    if (row == null || row.optString("info_hash", "").matches("^0*$")) continue;
                    JSONObject n = TorrentNormalize.normalizeResult(row.optString("info_hash"), row.optString("name"),
                            "", row.optLong("size", 0L), row.optInt("seeders", 0), row.optInt("leechers", 0),
                            null, null, "ApiBay", row.optString("imdb", im), null, null, null, "", null);
                    if (n != null) out.add(n);
                }
                return out;
            }
        }));
        if (!"tv".equals(type) && !"series".equals(type) && !"anime".equals(type)) {
            list.add(new AdapterSpec("YTS", new AdapterSpecRunner() {
                @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                    String term = !im.isEmpty() ? im : q;
                    if (term.isEmpty()) return Collections.emptyList();
                    JSONObject data = new JSONObject(httpText("https://yts.mx/api/v2/list_movies.json?query_term="
                            + URLEncoder.encode(term, "UTF-8") + "&limit=20&sort_by=seeds", "application/json", tmo));
                    JSONObject d = data.optJSONObject("data");
                    JSONArray movies = d != null ? d.optJSONArray("movies") : null;
                    if (movies == null) return Collections.emptyList();
                    List<JSONObject> out = new ArrayList<>();
                    for (int i = 0; i < movies.length(); i++) {
                        JSONObject m = movies.optJSONObject(i);
                        JSONArray trs = m != null ? m.optJSONArray("torrents") : null;
                        if (trs == null) continue;
                        String mTitle = m.optString("title_long", m.optString("title", ""));
                        String mImdb = m.optString("imdb_code", im);
                        for (int j = 0; j < trs.length(); j++) {
                            JSONObject tr = trs.optJSONObject(j);
                            if (tr == null) continue;
                            String lbl = (mTitle + " [" + tr.optString("quality", "") + "] [" + tr.optString("type", "WEB")
                                    + "] [" + tr.optString("video_codec", "x264") + "] [YTS]").replaceAll("\\s+", " ").trim();
                            JSONObject n = TorrentNormalize.normalizeResult(tr.optString("hash"), lbl, "",
                                    tr.optLong("size_bytes", 0L), tr.optInt("seeds", 0), tr.optInt("peers", 0),
                                    tr.optString("quality", ""), tr.optString("video_codec", ""), "YTS",
                                    mImdb, null, null, null, tr.optString("url", ""), null);
                            if (n != null) out.add(n);
                        }
                    }
                    return out;
                }
            }));
        }
        if (!imdbId.isEmpty()) {
            list.add(new AdapterSpec("Torrentio", new AdapterSpecRunner() {
                @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                    boolean isSeries = "tv".equals(t) || "series".equals(t) || "anime".equals(t) || (s >= 0 && e >= 0);
                    String stId = isSeries ? (im + ":" + Math.max(1, s) + ":" + Math.max(1, e)) : im;
                    String url = "https://torrentio.strem.fun/stream/" + (isSeries ? "series" : "movie") + "/"
                            + URLEncoder.encode(stId, "UTF-8") + ".json";
                    JSONArray streams = new JSONObject(httpText(url, "application/json", tmo)).optJSONArray("streams");
                    if (streams == null) return Collections.emptyList();
                    List<JSONObject> out = new ArrayList<>();
                    for (int i = 0; i < streams.length(); i++) {
                        JSONObject st = streams.optJSONObject(i);
                        if (st == null || st.optString("infoHash", "").isEmpty()) continue;
                        String txt = st.optString("title", st.optString("description", ""));
                        String firstLine = txt.split("\\r?\\n")[0].trim();
                        if (firstLine.isEmpty()) firstLine = (im + " " + st.optString("name", "")).trim();
                        int seeds = 0;
                        Matcher sm = Pattern.compile("👤\\s*(\\d+)").matcher(txt);
                        if (sm.find()) seeds = parseInt(sm.group(1), 0);
                        long sz = 0L;
                        Matcher szm = Pattern.compile("💾\\s*([\\d.,]+\\s*[KMGT]?i?B)", Pattern.CASE_INSENSITIVE).matcher(txt);
                        if (szm.find()) sz = TorrentNormalize.parseSizeBytes(szm.group(1));
                        List<String> trs = new ArrayList<>();
                        JSONArray srcArr = st.optJSONArray("sources");
                        if (srcArr != null) {
                            for (int k = 0; k < srcArr.length(); k++) {
                                String x = srcArr.optString(k, "");
                                if (x.startsWith("tracker:")) trs.add(x.substring(8));
                            }
                        }
                        Integer fIdx = st.has("fileIdx") ? st.optInt("fileIdx", -1) : null;
                        JSONObject n = TorrentNormalize.normalizeResult(st.optString("infoHash"), firstLine, "", sz, seeds, 0,
                                null, null, "Torrentio", im, isSeries ? Math.max(1, s) : null,
                                isSeries ? Math.max(1, e) : null, (fIdx != null && fIdx >= 0) ? fIdx : null, "", trs);
                        if (n != null) out.add(n);
                    }
                    return out;
                }
            }));
        }
        if (type.isEmpty() || "all".equals(type) || "anime".equals(type) || "tv".equals(type) || "series".equals(type)) {
            list.add(new AdapterSpec("Nyaa", new AdapterSpecRunner() {
                @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                    if (q.isEmpty()) return Collections.emptyList();
                    String xml = httpText("https://nyaa.si/?page=rss&q=" + URLEncoder.encode(q, "UTF-8") + "&c=1_2&f=0",
                            "application/rss+xml, application/xml, text/xml", tmo);
                    List<JSONObject> out = new ArrayList<>();
                    Matcher m = XML_ITEM_RE.matcher(xml);
                    while (m.find()) {
                        String b = m.group(0);
                        String link = xmlTag(b, "link");
                        JSONObject n = TorrentNormalize.normalizeResult(xmlTag(b, "infoHash"), xmlTag(b, "title"), "",
                                TorrentNormalize.parseSizeBytes(xmlTag(b, "size")),
                                parseInt(xmlTag(b, "seeders"), 0), parseInt(xmlTag(b, "leechers"), 0),
                                null, null, "Nyaa", im, null, null, null,
                                link.toLowerCase(Locale.US).contains(".torrent") ? link : "", null);
                        if (n != null) out.add(n);
                    }
                    return out;
                }
            }));
        }
        list.add(new AdapterSpec("Knaben", new AdapterSpecRunner() {
            @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                if (q.isEmpty()) return Collections.emptyList();
                JSONArray cats = new JSONArray();
                if ("movie".equals(t)) cats.put(3000000);
                else if ("tv".equals(t) || "series".equals(t)) cats.put(2000000);
                else if ("anime".equals(t)) cats.put(6000000);
                else { cats.put(2000000); cats.put(3000000); cats.put(6000000); }
                JSONObject req = new JSONObject().put("query", q).put("search_field", "title")
                        .put("categories", cats).put("size", 100).put("order_by", "seeders")
                        .put("order_direction", "desc").put("hide_unsafe", true).put("hide_xxx", true);
                JSONObject data = new JSONObject(httpPostJson("https://api.knaben.org/v1", req.toString(), null, tmo));
                JSONArray hits = data.optJSONArray("hits");
                if (hits == null) return Collections.emptyList();
                List<JSONObject> out = new ArrayList<>();
                for (int i = 0; i < hits.length(); i++) {
                    JSONObject h = hits.optJSONObject(i);
                    if (h == null) continue;
                    JSONObject n = TorrentNormalize.normalizeResult(h.optString("hash", ""), h.optString("title", ""),
                            h.optString("magnetUrl", ""), h.optLong("bytes", 0L), h.optInt("seeders", 0),
                            h.optInt("peers", 0), null, null, "Knaben", im, null, null, null,
                            h.optString("magnetLink", ""), null);
                    if (n != null) out.add(n);
                }
                return out;
            }
        }));
        list.add(new AdapterSpec("Bitsearch", new AdapterSpecRunner() {
            @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                if (q.isEmpty()) return Collections.emptyList();
                String txt = httpText("https://bitsearch.to/api/v1/search?q=" + URLEncoder.encode(q, "UTF-8") + "&limit=100&sort=seeders",
                        "application/json", tmo).trim();
                JSONArray rows;
                if (txt.startsWith("[")) rows = new JSONArray(txt);
                else {
                    JSONObject obj = new JSONObject(txt);
                    rows = obj.optJSONArray("results");
                    if (rows == null) rows = obj.optJSONArray("data");
                }
                if (rows == null) return Collections.emptyList();
                List<JSONObject> out = new ArrayList<>();
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject r = rows.optJSONObject(i);
                    if (r == null) continue;
                    String ih = r.optString("infohash", r.optString("info_hash", r.optString("hash", "")));
                    long sz = TorrentNormalize.parseSizeBytes(r.has("size") ? r.opt("size") : r.opt("sizeBytes"));
                    JSONObject n = TorrentNormalize.normalizeResult(ih, r.optString("title", r.optString("name", "")),
                            r.optString("magnet", ""), sz, r.optInt("seeders", 0), r.optInt("leechers", 0),
                            null, null, "Bitsearch", im, null, null, null, "", null);
                    if (n != null) out.add(n);
                }
                return out;
            }
        }));
        list.add(new AdapterSpec("Torrents-CSV", new AdapterSpecRunner() {
            @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                if (q.isEmpty()) return Collections.emptyList();
                JSONObject data = new JSONObject(httpText("https://torrents-csv.com/service/search?q="
                        + URLEncoder.encode(q, "UTF-8") + "&size=100", "application/json", tmo));
                JSONArray rows = data.optJSONArray("torrents");
                if (rows == null) return Collections.emptyList();
                List<JSONObject> out = new ArrayList<>();
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject r = rows.optJSONObject(i);
                    if (r == null) continue;
                    JSONObject n = TorrentNormalize.normalizeResult(r.optString("infohash"), r.optString("name"),
                            "", r.optLong("size_bytes", 0L), r.optInt("seeders", 0), r.optInt("leechers", 0),
                            null, null, "Torrents-CSV", im, null, null, null, "", null);
                    if (n != null) out.add(n);
                }
                return out;
            }
        }));
        if (!imdbId.isEmpty() && !"movie".equals(type)) {
            list.add(new AdapterSpec("EZTV", new AdapterSpecRunner() {
                @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                    String numImdb = im.replaceAll("(?i)^tt", "").trim();
                    if (!numImdb.matches("^\\d+$")) return Collections.emptyList();
                    JSONObject data = new JSONObject(httpText("https://eztv.re/api/get-torrents?imdb_id="
                            + URLEncoder.encode(numImdb, "UTF-8") + "&limit=100", "application/json", tmo));
                    JSONArray rows = data.optJSONArray("torrents");
                    if (rows == null) return Collections.emptyList();
                    List<JSONObject> out = new ArrayList<>();
                    for (int i = 0; i < rows.length(); i++) {
                        JSONObject r = rows.optJSONObject(i);
                        if (r == null || r.optString("hash", "").isEmpty()) continue;
                        int rs = r.optInt("season", 0);
                        int re = r.optInt("episode", 0);
                        if (s >= 0 && e >= 0 && rs > 0 && re > 0 && (rs != s || re != e)) continue;
                        JSONObject n = TorrentNormalize.normalizeResult(r.optString("hash"),
                                r.optString("title", r.optString("filename", "")),
                                r.optString("magnet_url", ""), r.optLong("size_bytes", 0L),
                                r.optInt("seeds", 0), r.optInt("peers", 0), null, null, "EZTV", im,
                                rs > 0 ? rs : null, re > 0 ? re : null, null, r.optString("torrent_url", ""), null);
                        if (n != null) out.add(n);
                    }
                    return out;
                }
            }));
        }
        list.add(new AdapterSpec("Archive.org", new AdapterSpecRunner() {
            @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                if (q.isEmpty()) return Collections.emptyList();
                String sq = "(" + q + ") AND mediatype:(movies)";
                JSONObject data = new JSONObject(httpText("https://archive.org/advancedsearch.php?q="
                        + URLEncoder.encode(sq, "UTF-8") + "&fl[]=identifier,title,year,item_size&sort[]=downloads+desc&rows=8&output=json",
                        "application/json", Math.min(4500, tmo)));
                JSONObject resp = data.optJSONObject("response");
                JSONArray docs = resp != null ? resp.optJSONArray("docs") : null;
                if (docs == null) return Collections.emptyList();
                List<JSONObject> out = new ArrayList<>();
                for (int i = 0; i < Math.min(4, docs.length()); i++) {
                    JSONObject doc = docs.optJSONObject(i);
                    String ident = doc != null ? doc.optString("identifier", "") : "";
                    if (ident.isEmpty()) continue;
                    try {
                        JSONObject meta = new JSONObject(httpText("https://archive.org/metadata/" + URLEncoder.encode(ident, "UTF-8"),
                                "application/json", 3200));
                        JSONArray files = meta.optJSONArray("files");
                        JSONObject md = meta.optJSONObject("metadata");
                        if (files == null) continue;
                        String trName = "";
                        String trBtih = "";
                        long bestVidSz = 0L;
                        for (int k = 0; k < files.length(); k++) {
                            JSONObject f = files.optJSONObject(k);
                            if (f == null) continue;
                            String fn = f.optString("name", "");
                            if (trName.isEmpty() && fn.toLowerCase(Locale.US).endsWith(".torrent")) {
                                trName = fn;
                                trBtih = f.optString("btih", "");
                            }
                            if (fn.matches("(?i).*\\.(?:mp4|mkv|webm|ogv|avi|m4v)$")) {
                                bestVidSz = Math.max(bestVidSz, f.optLong("size", 0L));
                            }
                        }
                        if (trName.isEmpty()) continue;
                        String ih = TorrentNormalize.normalizeInfohash(md != null ? md.optString("btih", trBtih) : trBtih);
                        if (ih.isEmpty()) continue;
                        String yr = doc.optString("year", "");
                        String title = doc.optString("title", ident) + (!yr.isEmpty() ? " (" + yr + ")" : "") + " [Archive.org]";
                        String tUrl = "https://archive.org/download/" + URLEncoder.encode(ident, "UTF-8") + "/" + URLEncoder.encode(trName, "UTF-8");
                        JSONObject n = TorrentNormalize.normalizeResult(ih, title, "", bestVidSz > 0 ? bestVidSz : doc.optLong("item_size", 0L),
                                15, 1, null, null, "Archive.org", "", null, null, null, tUrl, null);
                        if (n != null) out.add(n);
                    } catch (Exception ignored) {}
                }
                return out;
            }
        }));
        final String tzUrl = config.getTorznabUrl();
        final String tzKey = config.getTorznabKey();
        if (!tzUrl.isEmpty() && !tzKey.isEmpty() && tzUrl.matches("(?i)^https?://.*")) {
            list.add(new AdapterSpec("Torznab", new AdapterSpecRunner() {
                @Override public List<JSONObject> run(String q, String t, String im, int s, int e, int tmo) throws Exception {
                    if (q.isEmpty()) return Collections.emptyList();
                    if (!tzUrl.matches("(?i).*/api(?:\\b|/).*")) {
                        try {
                            String body = httpTextWithHeader(tzUrl + "/api/v1/search?query=" + URLEncoder.encode(q, "UTF-8") + "&type=search",
                                    "application/json", "X-Api-Key", tzKey, tmo);
                            JSONArray arr = new JSONArray(body);
                            List<JSONObject> out = new ArrayList<>();
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject r = arr.optJSONObject(i);
                                if (r == null) continue;
                                String rIm = r.has("imdbId") ? ("tt" + r.optString("imdbId", "").replaceAll("(?i)^tt", "")) : im;
                                JSONObject n = TorrentNormalize.normalizeResult(r.optString("infoHash", ""), r.optString("title", ""),
                                        r.optString("magnetUrl", ""), r.optLong("size", 0L), r.optInt("seeders", 0), r.optInt("leechers", 0),
                                        null, null, "Torznab", rIm, null, null, null, r.optString("downloadUrl", ""), null);
                                if (n != null) out.add(n);
                            }
                            return out;
                        } catch (Exception ignored) {}
                    }
                    String sep = tzUrl.contains("?") ? "&" : (tzUrl.toLowerCase(Locale.US).endsWith("/api") ? "?" : "/api?");
                    String xml = httpText(tzUrl + sep + "t=search&apikey=" + URLEncoder.encode(tzKey, "UTF-8")
                            + "&q=" + URLEncoder.encode(q, "UTF-8"), "application/xml, text/xml, application/rss+xml", tmo);
                    List<JSONObject> out = new ArrayList<>();
                    Matcher m = XML_ITEM_RE.matcher(xml);
                    while (m.find()) {
                        String b = m.group(0);
                        String link = xmlTag(b, "link");
                        Matcher mh = TZ_HASH_RE.matcher(b);
                        Matcher mm = TZ_MAG_RE.matcher(b);
                        Matcher ms = TZ_SIZE_RE.matcher(b);
                        Matcher mse = TZ_SEED_RE.matcher(b);
                        Matcher mp = TZ_PEER_RE.matcher(b);
                        String mag = mm.find() ? mm.group(1) : (link.toLowerCase(Locale.US).startsWith("magnet:") ? link : "");
                        long sz = ms.find() ? parseLong(ms.group(1), 0L) : TorrentNormalize.parseSizeBytes(xmlTag(b, "size"));
                        JSONObject n = TorrentNormalize.normalizeResult(mh.find() ? mh.group(1) : "", xmlTag(b, "title"), mag,
                                sz, mse.find() ? parseInt(mse.group(1), 0) : 0, mp.find() ? parseInt(mp.group(1), 0) : 0,
                                null, null, "Torznab", im, null, null, null,
                                !link.toLowerCase(Locale.US).startsWith("magnet:") ? link : "", null);
                        if (n != null) out.add(n);
                    }
                    return out;
                }
            }));
        }
        return list;
    }

    // ---------------------------------------------------------------- http + xml

    private String httpText(String urlStr, String accept, int tmoMs) throws Exception {
        return httpTextWithHeader(urlStr, accept, null, null, tmoMs);
    }

    private String httpTextWithHeader(String urlStr, String accept, String hdrName, String hdrVal, int tmoMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setConnectTimeout(Math.max(1500, Math.min(8000, tmoMs)));
        c.setReadTimeout(Math.max(1500, Math.min(12000, tmoMs)));
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", nextUa());
        c.setRequestProperty("Accept", accept);
        c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
        if (hdrName != null && hdrVal != null) c.setRequestProperty(hdrName, hdrVal);
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) throw new RuntimeException("HTTP " + code);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > 6 * 1024 * 1024) break;
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            c.disconnect();
        }
    }

    private String httpPostJson(String urlStr, String jsonBody, String accept, int tmoMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setConnectTimeout(Math.max(1500, Math.min(8000, tmoMs)));
        c.setReadTimeout(Math.max(1500, Math.min(12000, tmoMs)));
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("User-Agent", nextUa());
        c.setRequestProperty("Content-Type", "application/json");
        c.setRequestProperty("Accept", accept != null ? accept : "application/json");
        byte[] raw = jsonBody.getBytes(StandardCharsets.UTF_8);
        c.setFixedLengthStreamingMode(raw.length);
        try (OutputStream os = c.getOutputStream()) { os.write(raw); }
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) throw new RuntimeException("HTTP " + code);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            c.disconnect();
        }
    }

    private static String xmlTag(String block, String tagName) {
        Matcher m = Pattern.compile("<(?:[a-z0-9_-]+:)?" + Pattern.quote(tagName) + "\\b[^>]*>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?"
                + Pattern.quote(tagName) + ">", Pattern.CASE_INSENSITIVE).matcher(block);
        if (!m.find()) return "";
        String v = m.group(1);
        v = v.replaceAll("(?s)<!\\[CDATA\\[(.*?)\\]\\]>", "$1");
        return v.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                .replace("&quot;", "\"").replace("&apos;", "'").trim();
    }

    private static int parseInt(String s, int def) {
        try { return Integer.parseInt(String.valueOf(s).trim()); } catch (Exception e) { return def; }
    }

    private static long parseLong(String s, long def) {
        try { return Long.parseLong(String.valueOf(s).trim()); } catch (Exception e) { return def; }
    }
}
