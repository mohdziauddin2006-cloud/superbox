package com.superbox.mobile;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Multi-source Free Public Live TV aggregator (Free-TV, iptv-org, Shovo)
 * matching desktop/livetv.js with 30-minute memory + disk cache and family filter.
 */
public final class LiveTvAggregator {

    private static final String TAG = "SuperBoxLiveTV";
    private static final long CACHE_TTL_MS = 30L * 60L * 1000L;
    private static final Pattern NSFW_RE = Pattern.compile(
            "\\b(?:xxx|nsfw|adult|18\\+|erotic|porn|hentai|brazzers|playboy|penthouse|hustler|dorcel|camgirls?|livejasmin|strip|sex)\\b",
            Pattern.CASE_INSENSITIVE);

    private static final class SourceDef {
        final String name;
        final int priority;
        final int timeoutMs;
        final String url;
        final String fallbackUrl;

        SourceDef(String name, int priority, int timeoutMs, String url, String fallbackUrl) {
            this.name = name;
            this.priority = priority;
            this.timeoutMs = timeoutMs;
            this.url = url;
            this.fallbackUrl = fallbackUrl;
        }
    }

    private static final SourceDef[] SOURCES = new SourceDef[]{
            new SourceDef("Free-TV", 1, 8000, "https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8", null),
            new SourceDef("iptv-org", 2, 14000, "https://iptv-org.github.io/iptv/index.m3u", "https://iptv-org.github.io/iptv/index.country.m3u"),
            new SourceDef("Shovo", 3, 7000, "https://shovo127.github.io/IPTV-By-Shovo/index.m3u", null)
    };

    private static final Map<String, String> COUNTRY_MAP = new HashMap<>();
    static {
        COUNTRY_MAP.put("in", "India"); COUNTRY_MAP.put("us", "United States"); COUNTRY_MAP.put("usa", "United States");
        COUNTRY_MAP.put("uk", "United Kingdom"); COUNTRY_MAP.put("gb", "United Kingdom"); COUNTRY_MAP.put("ca", "Canada");
        COUNTRY_MAP.put("au", "Australia"); COUNTRY_MAP.put("pk", "Pakistan"); COUNTRY_MAP.put("bd", "Bangladesh");
        COUNTRY_MAP.put("np", "Nepal"); COUNTRY_MAP.put("ae", "UAE"); COUNTRY_MAP.put("uae", "UAE");
        COUNTRY_MAP.put("sa", "Saudi Arabia"); COUNTRY_MAP.put("de", "Germany"); COUNTRY_MAP.put("fr", "France");
        COUNTRY_MAP.put("es", "Spain"); COUNTRY_MAP.put("it", "Italy"); COUNTRY_MAP.put("br", "Brazil");
        COUNTRY_MAP.put("mx", "Mexico"); COUNTRY_MAP.put("ar", "Argentina"); COUNTRY_MAP.put("jp", "Japan");
        COUNTRY_MAP.put("kr", "South Korea"); COUNTRY_MAP.put("cn", "China"); COUNTRY_MAP.put("tw", "Taiwan");
        COUNTRY_MAP.put("hk", "Hong Kong"); COUNTRY_MAP.put("sg", "Singapore"); COUNTRY_MAP.put("my", "Malaysia");
        COUNTRY_MAP.put("id", "Indonesia"); COUNTRY_MAP.put("th", "Thailand"); COUNTRY_MAP.put("vn", "Vietnam");
        COUNTRY_MAP.put("ph", "Philippines"); COUNTRY_MAP.put("ru", "Russia"); COUNTRY_MAP.put("tr", "Turkey");
        COUNTRY_MAP.put("nl", "Netherlands"); COUNTRY_MAP.put("se", "Sweden"); COUNTRY_MAP.put("no", "Norway");
        COUNTRY_MAP.put("dk", "Denmark"); COUNTRY_MAP.put("fi", "Finland"); COUNTRY_MAP.put("pl", "Poland");
        COUNTRY_MAP.put("pt", "Portugal"); COUNTRY_MAP.put("ie", "Ireland"); COUNTRY_MAP.put("nz", "New Zealand");
        COUNTRY_MAP.put("za", "South Africa"); COUNTRY_MAP.put("ng", "Nigeria"); COUNTRY_MAP.put("eg", "Egypt");
        COUNTRY_MAP.put("int", "International"); COUNTRY_MAP.put("global", "International");
    }

    private static final Set<String> KNOWN_COUNTRIES = new HashSet<>();
    static {
        for (String v : COUNTRY_MAP.values()) KNOWN_COUNTRIES.add(v.toLowerCase(Locale.US));
    }

    private final File cacheFile;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Object stateLock = new Object();

    private boolean loadedDisk = false;
    private long cachedAt = 0L;
    private int sourcesOk = 0;
    private List<JSONObject> channels = new ArrayList<>();
    private JSONArray countriesJson = new JSONArray();
    private JSONArray categoriesJson = new JSONArray();
    private volatile boolean refreshing = false;

    public LiveTvAggregator(Context ctx) {
        this.cacheFile = new File(ctx.getApplicationContext().getCacheDir(), "sb-livetv-cache.json");
    }

    public void warmAsync() {
        pool.execute(new Runnable() {
            @Override public void run() {
                loadDiskOnce();
                if (channels.isEmpty() || System.currentTimeMillis() - cachedAt > CACHE_TTL_MS) {
                    refreshNow();
                }
            }
        });
    }

    public JSONObject queryChannels(String country, String category, String q, int page, int limit) {
        loadDiskOnce();
        boolean hadCache;
        long age;
        synchronized (stateLock) {
            hadCache = !channels.isEmpty();
            age = System.currentTimeMillis() - cachedAt;
        }
        boolean usedCache = hadCache;
        if (!hadCache) {
            Future<?> f = pool.submit(new Runnable() {
                @Override public void run() { refreshNow(); }
            });
            long deadline = System.currentTimeMillis() + 2500L;
            while (System.currentTimeMillis() < deadline) {
                synchronized (stateLock) {
                    if (channels.size() >= 60 || (!refreshing && !channels.isEmpty())) break;
                }
                try { Thread.sleep(120L); } catch (InterruptedException ignored) { break; }
            }
            if (!hadCache && f.isDone()) usedCache = false;
        } else if (age > CACHE_TTL_MS && !refreshing) {
            warmAsync();
        }

        String cFilter = country == null ? "" : country.trim().toLowerCase(Locale.US);
        String catFilter = category == null ? "" : category.trim().toLowerCase(Locale.US);
        String qFilter = q == null ? "" : q.trim().toLowerCase(Locale.US);
        int pg = Math.max(1, page);
        int lim = Math.max(1, Math.min(120, limit));

        List<JSONObject> snapshot;
        JSONArray cArr;
        JSONArray catArr;
        int sOk;
        synchronized (stateLock) {
            snapshot = new ArrayList<>(channels);
            cArr = countriesJson;
            catArr = categoriesJson;
            sOk = sourcesOk;
        }

        List<JSONObject> filtered = new ArrayList<>();
        for (JSONObject ch : snapshot) {
            if (!cFilter.isEmpty() && !"all".equals(cFilter)
                    && !ch.optString("country", "").toLowerCase(Locale.US).equals(cFilter)) continue;
            if (!catFilter.isEmpty() && !"all".equals(catFilter)
                    && !ch.optString("category", "").toLowerCase(Locale.US).equals(catFilter)) continue;
            if (!qFilter.isEmpty()) {
                String hay = (ch.optString("name", "") + " " + ch.optString("country", "")
                        + " " + ch.optString("category", "")).toLowerCase(Locale.US);
                if (!hay.contains(qFilter)) continue;
            }
            filtered.add(ch);
        }

        int start = Math.min(filtered.size(), (pg - 1) * lim);
        int end = Math.min(filtered.size(), start + lim);
        JSONArray slice = new JSONArray();
        for (int i = start; i < end; i++) slice.put(filtered.get(i));

        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
            out.put("total", filtered.size());
            out.put("catalogTotal", snapshot.size());
            out.put("page", pg);
            out.put("limit", lim);
            out.put("hasMore", end < filtered.size());
            out.put("countries", cArr);
            out.put("categories", catArr);
            out.put("channels", slice);
            out.put("sourcesOk", sOk);
            out.put("sourcesTotal", SOURCES.length);
            out.put("cached", usedCache);
        } catch (Exception ignored) {}
        return out;
    }

    private void refreshNow() {
        if (refreshing) return;
        refreshing = true;
        try {
            final List<ParsedCh> combined = Collections.synchronizedList(new ArrayList<ParsedCh>());
            final int[] okCounter = new int[]{0};
            List<Callable<Void>> tasks = new ArrayList<>();
            for (final SourceDef src : SOURCES) {
                tasks.add(new Callable<Void>() {
                    @Override public Void call() {
                        List<ParsedCh> parsed = fetchSource(src, src.url);
                        if ((parsed == null || parsed.isEmpty()) && src.fallbackUrl != null) {
                            parsed = fetchSource(src, src.fallbackUrl);
                        }
                        if (parsed != null && !parsed.isEmpty()) {
                            synchronized (okCounter) { okCounter[0]++; }
                            combined.addAll(parsed);
                            applyMerged(new ArrayList<>(combined), okCounter[0]);
                        }
                        return null;
                    }
                });
            }
            List<Future<Void>> fs = new ArrayList<>();
            for (Callable<Void> c : tasks) fs.add(pool.submit(c));
            for (Future<Void> f : fs) {
                try { f.get(15, TimeUnit.SECONDS); } catch (Exception ignored) { f.cancel(true); }
            }
            if (!combined.isEmpty()) {
                applyMerged(new ArrayList<>(combined), okCounter[0]);
                saveDiskCache();
            }
        } catch (Exception e) {
            Log.w(TAG, "refresh: " + e.getMessage());
        } finally {
            refreshing = false;
        }
    }

    private List<ParsedCh> fetchSource(SourceDef src, String url) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(Math.min(8000, src.timeoutMs));
            c.setReadTimeout(src.timeoutMs);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36");
            c.setRequestProperty("Accept", "audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain,*/*");
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) return Collections.emptyList();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    bos.write(buf, 0, n);
                    if (bos.size() > 16 * 1024 * 1024) break;
                }
            } finally {
                c.disconnect();
            }
            return parsePlaylist(new String(bos.toByteArray(), StandardCharsets.UTF_8), src);
        } catch (Exception e) {
            return Collections.emptyList();
        }
    }

    private void applyMerged(List<ParsedCh> all, int okCnt) {
        Collections.sort(all, new Comparator<ParsedCh>() {
            @Override public int compare(ParsedCh a, ParsedCh b) {
                if (a.priority != b.priority) return Integer.compare(a.priority, b.priority);
                return Integer.compare(b.logo.isEmpty() ? 0 : 1, a.logo.isEmpty() ? 0 : 1);
            }
        });
        Set<String> seenUrls = new HashSet<>();
        Map<String, JSONObject> seenKeys = new HashMap<>();
        List<JSONObject> merged = new ArrayList<>();
        for (ParsedCh ch : all) {
            String nu = ch.url.replaceAll("#.*$", "").trim();
            if (nu.isEmpty() || !seenUrls.add(nu)) continue;
            String key = ch.name.toLowerCase(Locale.US).replaceAll("[^a-z0-9]+", " ").trim()
                    + "|" + ch.country.toLowerCase(Locale.US);
            JSONObject prev = seenKeys.get(key);
            if (prev != null) {
                if (prev.optString("logo", "").isEmpty() && !ch.logo.isEmpty()) {
                    try { prev.put("logo", ch.logo); } catch (Exception ignored) {}
                }
                continue;
            }
            try {
                JSONObject o = new JSONObject();
                o.put("name", ch.name);
                o.put("logo", ch.logo);
                o.put("country", ch.country);
                o.put("category", ch.category);
                o.put("group", ch.group);
                o.put("source", ch.source);
                o.put("hd", ch.hd);
                o.put("ua", ch.ua);
                o.put("ref", ch.ref);
                o.put("url", ch.url);
                seenKeys.put(key, o);
                merged.add(o);
            } catch (Exception ignored) {}
        }

        Map<String, Integer> cMap = new HashMap<>();
        Map<String, Integer> catMap = new HashMap<>();
        for (JSONObject ch : merged) {
            String c = ch.optString("country", "International");
            String cat = ch.optString("category", "General");
            cMap.put(c, (cMap.containsKey(c) ? cMap.get(c) : 0) + 1);
            catMap.put(cat, (catMap.containsKey(cat) ? catMap.get(cat) : 0) + 1);
        }
        JSONArray cArr = sortFacet(cMap, new String[]{"India", "United States", "United Kingdom", "Canada", "Australia", "International", "Pakistan", "Bangladesh", "UAE", "Saudi Arabia"});
        JSONArray catArr = sortFacet(catMap, new String[]{"News", "Movies", "Sports", "Entertainment", "Music", "Kids", "Animation", "Documentary", "Science", "Comedy", "Education", "General"});

        synchronized (stateLock) {
            channels = merged;
            countriesJson = cArr;
            categoriesJson = catArr;
            cachedAt = System.currentTimeMillis();
            sourcesOk = okCnt;
        }
    }

    private static JSONArray sortFacet(Map<String, Integer> map, final String[] pref) {
        List<Map.Entry<String, Integer>> entries = new ArrayList<>(map.entrySet());
        final List<String> order = new ArrayList<>();
        Collections.addAll(order, pref);
        Collections.sort(entries, new Comparator<Map.Entry<String, Integer>>() {
            @Override public int compare(Map.Entry<String, Integer> a, Map.Entry<String, Integer> b) {
                int ia = order.indexOf(a.getKey());
                int ib = order.indexOf(b.getKey());
                if (ia >= 0 && ib >= 0) return Integer.compare(ia, ib);
                if (ia >= 0) return -1;
                if (ib >= 0) return 1;
                int cnt = Integer.compare(b.getValue(), a.getValue());
                return cnt != 0 ? cnt : a.getKey().compareTo(b.getKey());
            }
        });
        JSONArray arr = new JSONArray();
        for (Map.Entry<String, Integer> e : entries) {
            try { arr.put(new JSONObject().put("name", e.getKey()).put("count", e.getValue())); } catch (Exception ignored) {}
        }
        return arr;
    }

    private static List<ParsedCh> parsePlaylist(String txt, SourceDef src) {
        List<ParsedCh> out = new ArrayList<>();
        if (txt == null || txt.isEmpty()) return out;
        String[] lines = txt.split("\\r?\\n");
        ParsedCh cur = null;
        String extGrp = "";
        Pattern pId = Pattern.compile("tvg-id=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE);
        Pattern pName = Pattern.compile("tvg-name=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE);
        Pattern pLogo = Pattern.compile("tvg-logo=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE);
        Pattern pGrp = Pattern.compile("group-title=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE);
        Pattern pCty = Pattern.compile("tvg-country=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE);

        for (String raw : lines) {
            String ln = raw.trim();
            if (ln.isEmpty()) continue;
            if (ln.startsWith("#EXTINF")) {
                int comma = ln.lastIndexOf(',');
                String name = comma >= 0 ? ln.substring(comma + 1).trim() : "";
                String tvgId = match1(pId, ln);
                String tvgName = match1(pName, ln);
                String logo = match1(pLogo, ln);
                String grp = match1(pGrp, ln);
                if (grp.isEmpty()) grp = extGrp;
                String rawC = match1(pCty, ln);
                cur = new ParsedCh(name.isEmpty() ? (tvgName.isEmpty() ? "Channel" : tvgName) : name,
                        tvgId, logo, grp, rawC, src.name, src.priority);
                extGrp = "";
            } else if (ln.startsWith("#EXTGRP:")) {
                String g = ln.substring(8).trim();
                if (cur != null && cur.group.isEmpty()) cur.group = g;
                else extGrp = g;
            } else if (ln.startsWith("#")) {
                if (cur != null) {
                    Matcher m1 = Pattern.compile("http-user-agent=(.+)$", Pattern.CASE_INSENSITIVE).matcher(ln);
                    if (m1.find()) cur.ua = m1.group(1).trim();
                    Matcher m2 = Pattern.compile("http-refer(?:r|er)=(.+)$", Pattern.CASE_INSENSITIVE).matcher(ln);
                    if (m2.find()) cur.ref = m2.group(1).trim();
                }
            } else if (cur != null && ln.matches("(?i)^https?://.*")) {
                String check = cur.name + " " + cur.group + " " + cur.tvgId + " " + ln;
                if (!NSFW_RE.matcher(check).find()) {
                    cur.country = normalizeCountry(cur.rawCountry, cur.tvgId, cur.group);
                    cur.category = normalizeCategory(cur.group, cur.name);
                    cur.hd = src.priority == 1 || cur.name.matches("(?i).*\\b(hd|fhd|uhd|4k|1080p|720p)\\b.*");
                    cur.name = cur.name.replaceAll("(?i)\\s*\\((?:1080p|720p|480p|360p|Geo-blocked|Not 24/7)\\)\\s*", " ")
                            .replaceAll("\\s+", " ").trim();
                    if (cur.name.isEmpty()) cur.name = "Channel";
                    if (!cur.logo.matches("(?i)^https?://.*")) cur.logo = "";
                    if (cur.group.isEmpty()) cur.group = cur.category;
                    cur.url = ln;
                    out.add(cur);
                }
                cur = null;
            } else {
                cur = null;
            }
        }
        return out;
    }

    private static String match1(Pattern p, String s) {
        Matcher m = p.matcher(s);
        return m.find() ? m.group(1).trim() : "";
    }

    private static String normalizeCountry(String raw, String tvgId, String grp) {
        List<String> cands = new ArrayList<>();
        cands.add(raw); cands.add(grp);
        if (tvgId != null) {
            Matcher m = Pattern.compile("\\.([a-z]{2,3})(?:@|$)", Pattern.CASE_INSENSITIVE).matcher(tvgId);
            if (m.find()) cands.add(m.group(1));
        }
        for (String c : cands) {
            if (c == null) continue;
            String s = c.split(";")[0].trim();
            if (s.isEmpty()) continue;
            String low = s.toLowerCase(Locale.US);
            if (COUNTRY_MAP.containsKey(low)) return COUNTRY_MAP.get(low);
            if (KNOWN_COUNTRIES.contains(low)) return s.substring(0, 1).toUpperCase(Locale.US) + s.substring(1);
        }
        return "International";
    }

    private static String normalizeCategory(String grp, String name) {
        String t = ((grp == null ? "" : grp) + " " + (name == null ? "" : name)).toLowerCase(Locale.US);
        if (t.matches(".*\\b(news|cnn|bbc news|al jazeera|euronews|wion|ndtv|cnbc|bloomberg|weather|aaj tak)\\b.*")) return "News";
        if (t.matches(".*\\b(sport|sports|cricket|football|soccer|tennis|racing|f1|nba|nfl|ufc|espn)\\b.*")) return "Sports";
        if (t.matches(".*\\b(movie|movies|cinema|film|plex|pluto.*movies|hollywood|bollywood|thriller|action|drama)\\b.*")) return "Movies";
        if (t.matches(".*\\b(kid|kids|children|cartoon|nick|disney|pbs kids|pogo|cn|cartoon network)\\b.*")) return "Kids";
        if (t.matches(".*\\b(anim|anime|animation)\\b.*")) return "Animation";
        if (t.matches(".*\\b(music|mtv|vevo|vh1|radio|jazz|hits|concert|beats)\\b.*")) return "Music";
        if (t.matches(".*\\b(doc|documentary|history|discovery|nat geo|national geographic|wildlife|nature)\\b.*")) return "Documentary";
        if (t.matches(".*\\b(science|tech|nasa|space)\\b.*")) return "Science";
        if (t.matches(".*\\b(comedy|humor|laugh|standup|sitcom)\\b.*")) return "Comedy";
        if (t.matches(".*\\b(edu|education|learning|university)\\b.*")) return "Education";
        if (t.matches(".*\\b(entertain|lifestyle|food|cooking|travel|reality|tv)\\b.*")) return "Entertainment";
        return "General";
    }

    private void loadDiskOnce() {
        synchronized (stateLock) {
            if (loadedDisk) return;
            loadedDisk = true;
            if (!cacheFile.isFile()) return;
            try (FileInputStream in = new FileInputStream(cacheFile)) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                JSONObject j = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
                JSONArray arr = j.optJSONArray("channels");
                if (arr != null && arr.length() > 0) {
                    List<ParsedCh> tmp = new ArrayList<>(arr.length());
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject o = arr.optJSONObject(i);
                        if (o == null) continue;
                        if (NSFW_RE.matcher(o.optString("name", "") + " " + o.optString("url", "")).find()) continue;
                        ParsedCh ch = new ParsedCh(o.optString("name"), "", o.optString("logo"),
                                o.optString("group"), o.optString("country"), o.optString("source"), 1);
                        ch.country = o.optString("country", "International");
                        ch.category = o.optString("category", "General");
                        ch.hd = o.optBoolean("hd", false);
                        ch.ua = o.optString("ua", "");
                        ch.ref = o.optString("ref", "");
                        ch.url = o.optString("url", "");
                        if (!ch.url.isEmpty()) tmp.add(ch);
                    }
                    if (!tmp.isEmpty()) {
                        channels = new ArrayList<>();
                        for (int i = 0; i < arr.length(); i++) channels.add(arr.getJSONObject(i));
                        cachedAt = j.optLong("at", System.currentTimeMillis());
                        sourcesOk = j.optInt("sourcesOk", 1);
                        if (j.has("countries")) countriesJson = j.getJSONArray("countries");
                        if (j.has("categories")) categoriesJson = j.getJSONArray("categories");
                    }
                }
            } catch (Exception ignored) {}
        }
    }

    private void saveDiskCache() {
        try {
            JSONObject j = new JSONObject();
            synchronized (stateLock) {
                j.put("at", cachedAt);
                j.put("sourcesOk", sourcesOk);
                j.put("countries", countriesJson);
                j.put("categories", categoriesJson);
                JSONArray arr = new JSONArray();
                for (JSONObject o : channels) arr.put(o);
                j.put("channels", arr);
            }
            File tmp = new File(cacheFile.getParentFile(), cacheFile.getName() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(j.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
            if (cacheFile.exists()) cacheFile.delete();
            tmp.renameTo(cacheFile);
        } catch (Exception ignored) {}
    }

    private static final class ParsedCh {
        String name, tvgId, logo, group, rawCountry, country, category, source, ua = "", ref = "", url = "";
        int priority;
        boolean hd;

        ParsedCh(String name, String tvgId, String logo, String group, String rawCountry, String source, int priority) {
            this.name = name; this.tvgId = tvgId; this.logo = logo;
            this.group = group; this.rawCountry = rawCountry;
            this.source = source; this.priority = priority;
        }
    }
}
