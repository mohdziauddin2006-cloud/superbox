package com.superbox.mobile;

import android.content.Context;
import android.util.Log;

import com.superbox.mobile.torrent.TorrentEngine;
import com.superbox.mobile.torrent.TorrentNormalize;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Plexo-style segmented parallel download engine + strict full-video sniffer
 * shared across Android Phone and Android TV.
 */
public class DownloadManager {
    private static final String TAG = "SuperBoxDl";
    private static final int DEFAULT_CHUNK = 2 * 1024 * 1024;
    private static final int LARGE_CHUNK = 4 * 1024 * 1024;
    private static final long LARGE_THRESHOLD = 100L * 1024 * 1024;
    private static final long MIN_SNIFF_BYTES = 2L * 1024 * 1024;
    private static final long MIN_PARALLEL_BYTES = 4L * 1024 * 1024;
    private static final int TAIL_RACE_THRESHOLD = 4;
    private static final int MAX_CONCURRENT_DOWNLOADS = 2;

    public interface Net {
        HttpURLConnection open(String url, String referer, String range, boolean direct) throws IOException;
    }

    public interface Resolver {
        JSONObject resolve(Item it) throws Exception;
    }

    private static class ThrottleException extends IOException {
        final int code;
        final long retryAfterMs;
        final boolean fromProxy;
        ThrottleException(int code, long retryAfterMs, boolean fromProxy) {
            super("HTTP " + code);
            this.code = code;
            this.retryAfterMs = retryAfterMs;
            this.fromProxy = fromProxy;
        }
    }

    private static class HostThrottle {
        volatile boolean bypassProxy = false;
        volatile long cooldownUntil = 0L;
    }

    public static class Item {
        public String id = "";
        public String title = "";
        public String url = "";
        public String kind = "mp4";
        public String type = "";
        public String status = "queued";
        public long total = 0;
        public long received = 0;
        public long createdAt = 0;
        public long updatedAt = 0;
        public String error = "";
        public int segments = 0;
        public int segmentsDone = 0;
        public boolean[] chunks;
        public boolean[] doneSegs;
        public boolean ranges = false;
        public String ref = "";
        public String page = "";
        public String poster = "";
        public String localPoster = "";
        public String quality = "Auto";
        public final List<String> qualities = new ArrayList<>();
        public String variant = "";
        public int duration = 0;
        public boolean live = false;
        public boolean adult = false;
        public int maxConnections = 0;
        public int activeWorkers = 0;
        public int maxWorkers = 0;
        public long speed = 0;
        public long eta = 0;
        public int season = -1;
        public int episode = -1;
        public String seriesTitle = "";
        public JSONObject meta = null;
        public JSONObject headers = null;
        public String source = "";
        public String format = "";
        public String infohash = "";
        public String readingSeriesId = "";
        public String chapterId = "";
        public String chapterTitle = "";
        public int fileIdx = -1;
        public final List<String> pages = new ArrayList<>();
        public final List<String> interfaces = new ArrayList<>();

        transient long lastSampleAt = 0;
        transient long lastSampleBytes = 0;
        transient long lastPersistAt = 0;
        transient volatile long gen = 0;
        transient volatile boolean paused = false;
        transient volatile boolean cancelled = false;
        transient volatile boolean bypassProxy = false;
        transient volatile boolean reResolvedOnce = false;
        transient final List<HttpURLConnection> conns =
                Collections.synchronizedList(new ArrayList<HttpURLConnection>());

        void abortAll() {
            synchronized (conns) {
                for (HttpURLConnection c : conns) {
                    try { c.disconnect(); } catch (Exception ignored) {}
                }
                conns.clear();
            }
        }
    }

    private static class ProbeResult {
        String url;
        String kind = "file";
        String type = "";
        long total = 0;
        boolean ranges = false;
        String headText = "";
        int status = 0;
        long retryAfterMs = 0;
        boolean throttled = false;
    }

    private static class MasterPlaylistInfo {
        final List<VariantInfo> variants = new ArrayList<>();
        final List<AudioRendition> audios = new ArrayList<>();
    }

    private static class VariantInfo {
        long bw;
        String label;
        String resolution;
        String audioGroup;
        String url;
    }

    private static class AudioRendition {
        String group;
        boolean isDefault;
        String url;
    }

    private static class ParsedPlaylist {
        final List<SegmentJob> segs = new ArrayList<>();
        final List<String> durs = new ArrayList<>();
        String mapUri = null;
        String mapRange = null;
        int duration = 0;
        boolean endList = false;
    }

    private static class SegmentJob {
        int jobIdx;
        int seq;
        String url;
        String keyUri;
        String keyIv;
        String byteRange;
        File outFile;
    }

    private static class FetchTextRes {
        final String text;
        final String finalUrl;
        FetchTextRes(String text, String finalUrl) {
            this.text = text;
            this.finalUrl = finalUrl;
        }
    }

    private static class ByteRangeSpec {
        final String range;
        final long next;
        ByteRangeSpec(String range, long next) {
            this.range = range;
            this.next = next;
        }
    }

    private final Context context;
    private final Net net;
    private volatile Resolver resolver = null;
    private volatile TorrentEngine torrentEngine = null;
    private volatile BooksBridge booksBridge = null;
    private volatile JSONObject activeMediaContext = null;
    private final File root;
    private final File indexFile;
    private final File configFile;
    private final Map<String, Item> items = new HashMap<>();
    private final List<JSONObject> sniffed = new ArrayList<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final ScheduledExecutorService tickerExec = Executors.newSingleThreadScheduledExecutor();
    private final Object lock = new Object();
    private final Set<String> activeDownloads = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
    private final ConcurrentHashMap<String, HostThrottle> hostThrottles = new ConcurrentHashMap<>();

    private volatile int configMaxConnections = 4;
    private volatile boolean configSlowMode = false;
    private volatile long lastIfaceProbeAt = 0;
    private final List<String> cachedInterfaces = Collections.synchronizedList(new ArrayList<String>());

    public void setResolver(Resolver resolver) {
        this.resolver = resolver;
    }

    public void setTorrentEngine(TorrentEngine engine) {
        this.torrentEngine = engine;
    }

    public void setBooksBridge(BooksBridge books) {
        this.booksBridge = books;
    }

    public DownloadManager(Context context, Net net) {
        this.context = context.getApplicationContext();
        this.net = net;
        this.root = new File(this.context.getFilesDir(), "downloads");
        this.indexFile = new File(root, "index.json");
        this.configFile = new File(root, "config.json");
        //noinspection ResultOfMethodCallIgnored
        root.mkdirs();
        loadConfig();
        load();
    }

    // --------------------------------------------------------- config & index

    private void loadConfig() {
        try {
            if (!configFile.exists()) return;
            JSONObject j = new JSONObject(readFile(configFile));
            configSlowMode = j.optBoolean("slowMode", false);
            configMaxConnections = clampInt(j.optInt("maxConnections", 4), 2, 12);
        } catch (Exception ignored) {}
    }

    public JSONObject getConfig() {
        refreshInterfaces(false);
        JSONObject j = new JSONObject();
        try {
            j.put("slowMode", configSlowMode);
            j.put("maxConnections", configMaxConnections);
            JSONArray ifa = new JSONArray();
            synchronized (cachedInterfaces) {
                for (String s : cachedInterfaces) ifa.put(s);
            }
            j.put("interfaces", ifa);
        } catch (Exception ignored) {}
        return j;
    }

    public JSONObject setConfig(JSONObject patch) {
        if (patch != null) {
            if (patch.has("slowMode")) configSlowMode = patch.optBoolean("slowMode", configSlowMode);
            if (patch.has("maxConnections")) {
                configMaxConnections = clampInt(patch.optInt("maxConnections", configMaxConnections), 2, 12);
            }
            try {
                JSONObject j = new JSONObject();
                j.put("slowMode", configSlowMode);
                j.put("maxConnections", configMaxConnections);
                writeFile(configFile, j.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) {}
        }
        return getConfig();
    }

    private void refreshInterfaces(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && now - lastIfaceProbeAt < 60000L && !cachedInterfaces.isEmpty()) return;
        lastIfaceProbeAt = now;
        List<String> found = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> nis = NetworkInterface.getNetworkInterfaces();
            while (nis != null && nis.hasMoreElements()) {
                NetworkInterface ni = nis.nextElement();
                String name = ni.getName() == null ? "" : ni.getName();
                if (!ni.isUp() || ni.isLoopback() || ni.isVirtual()) continue;
                String low = name.toLowerCase(Locale.US);
                if (low.startsWith("ap") || low.startsWith("swlan") || low.startsWith("v4-")
                        || low.contains("ccmni") || low.contains("clat") || low.startsWith("p2p")
                        || low.equals("lo") || low.contains("tun") || low.contains("tap")
                        || low.contains("wg") || low.contains("ipsec") || low.contains("dummy")
                        || low.contains("docker") || low.contains("veth") || low.startsWith("br-")
                        || low.contains("rmnet_r") || low.contains("r_rmnet") || low.contains("epdg")
                        || (low.startsWith("wlan") && (low.contains("ap") || "wlan1".equals(low)))) {
                    continue;
                }
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && !addr.isLinkLocalAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip != null && !ip.startsWith("192.168.50.")
                                && !ip.startsWith("192.168.43.") && !ip.startsWith("192.168.49.")
                                && !ip.startsWith("192.168.137.") && !ip.startsWith("192.0.0.")) {
                            found.add(name + " (" + ip + ")");
                        }
                    }
                }
            }
        } catch (Exception ignored) {}
        if (found.isEmpty()) found.add("default");
        synchronized (cachedInterfaces) {
            cachedInterfaces.clear();
            cachedInterfaces.addAll(found);
        }
    }

    private void load() {
        synchronized (lock) {
            try {
                if (!indexFile.exists()) return;
                String raw = readFile(indexFile);
                JSONObject j = new JSONObject(raw);
                JSONArray arr = j.optJSONArray("items");
                if (arr == null) return;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    Item it = fromJson(o);
                    if (it.id.isEmpty()) continue;
                    if ("done".equals(it.status)) it.status = "completed";
                    if ("downloading".equals(it.status) || "queued".equals(it.status)) {
                        it.status = (it.received > 0 || it.segmentsDone > 0) ? "paused" : "error";
                        if ("error".equals(it.status)) it.error = "Interrupted before any bytes were saved";
                    }
                    items.put(it.id, it);
                }
            } catch (Exception e) {
                Log.w(TAG, "index load: " + e.getMessage());
            }
        }
    }

    private Item fromJson(JSONObject o) {
        Item it = new Item();
        it.id = o.optString("id", "");
        it.title = o.optString("title", "Download");
        it.url = o.optString("url", "");
        it.kind = o.optString("kind", "mp4");
        it.type = o.optString("type", "");
        it.status = o.optString("status", "paused");
        it.total = o.optLong("total", 0);
        it.received = o.optLong("received", 0);
        it.createdAt = o.optLong("createdAt", 0);
        it.updatedAt = o.optLong("updatedAt", 0);
        it.error = o.optString("error", "");
        it.segments = o.optInt("segments", 0);
        it.segmentsDone = o.optInt("segmentsDone", 0);
        it.ranges = o.optBoolean("ranges", false);
        it.ref = o.optString("ref", "");
        it.page = o.optString("page", "");
        it.poster = o.optString("poster", "");
        it.localPoster = o.optString("localPoster", "");
        it.quality = o.optString("quality", "Auto");
        it.variant = o.optString("variant", "");
        it.duration = o.optInt("duration", 0);
        it.live = o.optBoolean("live", false);
        it.adult = o.optBoolean("adult", false);
        it.maxConnections = o.optInt("maxConnections", 0);
        it.season = o.optInt("season", -1);
        it.episode = o.optInt("episode", -1);
        it.seriesTitle = o.optString("seriesTitle", "");
        it.meta = o.optJSONObject("meta");
        it.headers = o.optJSONObject("headers");
        it.source = o.optString("source", "");
        it.format = o.optString("format", "");
        it.infohash = o.optString("infohash", "");
        it.readingSeriesId = o.optString("readingSeriesId", "");
        it.chapterId = o.optString("chapterId", "");
        it.chapterTitle = o.optString("chapterTitle", "");
        it.fileIdx = o.optInt("fileIdx", -1);
        JSONArray pgs = o.optJSONArray("pages");
        if (pgs != null) {
            for (int i = 0; i < pgs.length(); i++) {
                String pu = pgs.optString(i, "");
                if (!pu.isEmpty()) it.pages.add(pu);
            }
        }
        JSONArray qs = o.optJSONArray("qualities");
        if (qs != null) {
            for (int i = 0; i < qs.length(); i++) {
                String qv = qs.optString(i, "");
                if (!qv.isEmpty()) it.qualities.add(qv);
            }
        }
        JSONArray ch = o.optJSONArray("chunks");
        if (ch != null) {
            it.chunks = new boolean[ch.length()];
            for (int i = 0; i < ch.length(); i++) it.chunks[i] = ch.optBoolean(i, false);
        }
        JSONArray ds = o.optJSONArray("doneSegs");
        if (ds != null) {
            it.doneSegs = new boolean[ds.length()];
            for (int i = 0; i < ds.length(); i++) it.doneSegs[i] = ds.optBoolean(i, false);
        }
        return it;
    }

    private JSONObject toJson(Item it) {
        JSONObject o = new JSONObject();
        try {
            boolean isDone = "completed".equals(it.status) || "done".equals(it.status);
            String pubStatus = isDone ? "completed" : it.status;
            double pct;
            if (isDone) pct = 100.0;
            else if (("hls".equals(it.kind) || "reading".equals(it.kind)) && it.segments > 0) {
                pct = Math.min(99.9, Math.round(it.segmentsDone * 1000.0 / it.segments) / 10.0);
            } else if (it.total > 0) {
                pct = Math.min(99.9, Math.round(it.received * 1000.0 / it.total) / 10.0);
            } else {
                pct = 0.0;
            }
            o.put("id", it.id);
            o.put("title", it.title);
            o.put("url", it.url);
            o.put("kind", it.kind);
            o.put("type", it.type);
            o.put("status", pubStatus);
            o.put("total", it.total);
            o.put("received", it.received);
            o.put("createdAt", it.createdAt);
            o.put("updatedAt", it.updatedAt);
            o.put("error", it.error);
            o.put("segments", it.segments);
            o.put("segmentsDone", it.segmentsDone);
            o.put("ranges", it.ranges);
            o.put("ref", it.ref);
            o.put("page", it.page);
            o.put("poster", it.poster);
            o.put("localPoster", it.localPoster);
            o.put("posterUrl", !it.localPoster.isEmpty() ? it.localPoster : it.poster);
            o.put("quality", it.quality);
            o.put("variant", it.variant);
            o.put("duration", it.duration);
            o.put("live", it.live);
            o.put("adult", it.adult);
            o.put("activeWorkers", it.activeWorkers);
            o.put("maxWorkers", it.maxWorkers);
            o.put("speed", it.speed);
            o.put("eta", it.eta);
            o.put("percent", pct);
            o.put("totalHuman", human(it.total > 0 ? it.total : (isDone ? it.received : 0)));
            o.put("receivedHuman", human(it.received));
            if (it.season >= 0) o.put("season", it.season);
            if (it.episode >= 0) o.put("episode", it.episode);
            if (!it.seriesTitle.isEmpty()) o.put("seriesTitle", it.seriesTitle);
            if (it.meta != null) o.put("meta", it.meta);
            if (it.headers != null) o.put("headers", it.headers);
            if (!it.source.isEmpty()) o.put("source", it.source);
            if (!it.format.isEmpty()) o.put("format", it.format);
            if (!it.infohash.isEmpty()) o.put("infohash", it.infohash);
            if (!it.readingSeriesId.isEmpty()) o.put("readingSeriesId", it.readingSeriesId);
            if (!it.chapterId.isEmpty()) o.put("chapterId", it.chapterId);
            if (!it.chapterTitle.isEmpty()) o.put("chapterTitle", it.chapterTitle);
            if (it.fileIdx >= 0) o.put("fileIdx", it.fileIdx);
            if (!it.pages.isEmpty()) {
                JSONArray pa = new JSONArray();
                for (String p : it.pages) pa.put(p);
                o.put("pages", pa);
            }
            String playPath = "";
            if (isDone) {
                if ("reading".equals(it.kind)) playPath = "/offline/" + it.id + "/manifest.json";
                else if ("hls".equals(it.kind)) playPath = "/offline/" + it.id + "/index.m3u8";
                else playPath = "/offline/" + it.id + "/media" + extFor(it);
            }
            o.put("playUrl", playPath);
            if (!it.qualities.isEmpty()) {
                JSONArray qa = new JSONArray();
                for (String q : it.qualities) qa.put(q);
                o.put("qualities", qa);
            }
            if (!it.interfaces.isEmpty()) {
                JSONArray ia = new JSONArray();
                for (String s : it.interfaces) ia.put(s);
                o.put("interfaces", ia);
            }
            if (it.chunks != null) {
                JSONArray a = new JSONArray();
                for (boolean b : it.chunks) a.put(b);
                o.put("chunks", a);
            }
            if (it.doneSegs != null) {
                JSONArray a = new JSONArray();
                for (boolean b : it.doneSegs) a.put(b);
                o.put("doneSegs", a);
            }
        } catch (Exception ignored) {}
        return o;
    }

    private void persist(boolean force) {
        synchronized (lock) {
            long now = System.currentTimeMillis();
            if (!force && now - lastGlobalPersistAt < 900L) return;
            lastGlobalPersistAt = now;
            try {
                JSONArray arr = new JSONArray();
                List<Item> list = new ArrayList<>(items.values());
                Collections.sort(list, new java.util.Comparator<Item>() {
                    @Override public int compare(Item a, Item b) {
                        return Long.compare(b.createdAt, a.createdAt);
                    }
                });
                for (Item it : list) arr.put(toJson(it));
                JSONObject j = new JSONObject();
                j.put("version", 2);
                j.put("items", arr);
                File tmp = new File(root, "index.tmp");
                try (FileOutputStream fo = new FileOutputStream(tmp)) {
                    fo.write(j.toString().getBytes(StandardCharsets.UTF_8));
                    fo.getFD().sync();
                }
                if (indexFile.exists() && !indexFile.delete()) Log.w(TAG, "index delete failed");
                if (!tmp.renameTo(indexFile)) Log.w(TAG, "index rename failed");
            } catch (Exception e) {
                Log.w(TAG, "persist: " + e.getMessage());
            }
        }
    }

    private volatile long lastGlobalPersistAt = 0;

    public JSONArray list() {
        synchronized (lock) {
            List<Item> list = new ArrayList<>(items.values());
            Collections.sort(list, new java.util.Comparator<Item>() {
                @Override public int compare(Item a, Item b) {
                    return Long.compare(b.createdAt, a.createdAt);
                }
            });
            JSONArray arr = new JSONArray();
            long now = System.currentTimeMillis();
            for (Item it : list) {
                if ("downloading".equals(it.status)) {
                    if (it.lastSampleAt > 0 && now > it.lastSampleAt) {
                        long sp = Math.max(0, (it.received - it.lastSampleBytes) * 1000L / (now - it.lastSampleAt));
                        it.speed = sp;
                        if (sp > 1 && "hls".equals(it.kind) && it.segments > 0 && it.segmentsDone > 0) {
                            long rem = Math.max(0, it.segments - it.segmentsDone);
                            long avgSeg = Math.max(1, it.received / Math.max(1, it.segmentsDone));
                            it.eta = (rem * avgSeg) / sp;
                        } else if (sp > 1 && it.total > 0) {
                            it.eta = Math.max(0, (it.total - it.received) / sp);
                        }
                    }
                    it.lastSampleAt = now;
                    it.lastSampleBytes = it.received;
                } else {
                    it.speed = 0;
                    it.eta = 0;
                    it.activeWorkers = 0;
                }
                arr.put(toJson(it));
            }
            return arr;
        }
    }

    public JSONObject item(String id) {
        synchronized (lock) {
            Item it = items.get(String.valueOf(id));
            return it == null ? null : toJson(it);
        }
    }

    // ---------------------------------------------------------------- sniff

    public static boolean isSegmentUrl(String url, String type, long size) {
        String u = url == null ? "" : url;
        String t = type == null ? "" : type.toLowerCase(Locale.US);
        String pathOnly = u.split("[?#]")[0];
        if (pathOnly.matches("(?i).*\\.(?:m3u8|mpd)$") || t.contains("mpegurl") || t.contains("dash+xml")) {
            return false;
        }
        String low = pathOnly.toLowerCase(Locale.US);
        if (low.matches(".*/(?:seg|segment|chunk|frag|fragment)[-_./]?\\d+(?:\\.[a-z0-9]+)?$")
                || low.matches(".*/init(?:[-_.]?\\d+)?\\.(?:mp4|m4s|cmf[va]?)$")
                || low.matches(".*\\.(?:m4s|m4f|cmfv|cmfa|f4s|vtt|srt)$")) {
            return true;
        }
        if (low.endsWith(".ts") && size > 0 && size < 15L * 1024 * 1024) return true;
        if ((t.contains("video/iso.segment") || t.contains("video/mp2t"))
                && (size == 0 || size < 15L * 1024 * 1024)) {
            return true;
        }
        if (size > 0 && size < MIN_SNIFF_BYTES) return true;
        return false;
    }

    private static String canonicalUrl(String url) {
        try {
            URL u = new URL(url.trim());
            String s = u.toString();
            int hash = s.indexOf('#');
            return hash >= 0 ? s.substring(0, hash) : s;
        } catch (Exception e) {
            int hash = url.indexOf('#');
            return hash >= 0 ? url.substring(0, hash) : url;
        }
    }

    public void sniff(String url, String title, String kind) {
        JSONObject p = new JSONObject();
        try {
            p.put("url", url == null ? "" : url);
            if (title != null) p.put("title", title);
            if (kind != null) p.put("kind", kind);
        } catch (Exception ignored) {}
        sniff(p);
    }

    public void setActiveMedia(JSONObject ctx) {
        if (ctx == null || ctx.optString("title", "").trim().isEmpty()) {
            this.activeMediaContext = null;
            return;
        }
        try {
            JSONObject copy = new JSONObject(ctx.toString());
            if (!copy.has("ts")) copy.put("ts", System.currentTimeMillis());
            this.activeMediaContext = copy;
        } catch (Exception ignored) {}
    }

    private static String sniffCollapseKey(String title, String seriesTitle, int season, int episode) {
        String base = (seriesTitle != null && !seriesTitle.trim().isEmpty()) ? seriesTitle : title;
        if (base == null) return "";
        String norm = base.toLowerCase(Locale.US).replaceAll("[^a-z0-9]+", " ").trim();
        if (norm.isEmpty()) return "";
        return norm + ":" + season + ":" + episode;
    }

    public JSONObject sniff(JSONObject p) {
        if (p == null) return null;
        String url = p.optString("url", "").trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
        boolean allowLocal = p.optBoolean("allowLocal", false);
        if (!allowLocal && (url.contains("127.0.0.1") || url.contains("localhost") || url.contains("[::1]"))) {
            return null;
        }
        String type = p.optString("type", "");
        long size = p.optLong("size", 0);
        boolean force = p.optBoolean("force", false);
        if (!force && isSegmentUrl(url, type, size)) return null;

        String k = p.optString("kind", "");
        if (k.isEmpty() || "file".equals(k)) k = guessKind(url, type, p.optString("headText", ""));
        if ("file".equals(k) && !force) return null;
        if ("mp4".equals(k) && !force && size > 0 && size < MIN_SNIFF_BYTES) return null;

        String key = canonicalUrl(url);
        String title = p.optString("title", "").trim();
        String poster = p.optString("poster", "");
        String quality = p.optString("quality", "");
        String seriesTitle = p.optString("seriesTitle", "").trim();
        int season = p.optInt("season", -1);
        int episode = p.optInt("episode", -1);

        JSONObject am = activeMediaContext;
        if ((title.isEmpty() || "detected stream".equalsIgnoreCase(title)) && am != null) {
            long ts = am.optLong("ts", 0L);
            if (ts <= 0 || System.currentTimeMillis() - ts < 3L * 3600L * 1000L) {
                title = am.optString("title", "").trim();
                if (poster.isEmpty()) poster = am.optString("poster", "");
                if (seriesTitle.isEmpty()) seriesTitle = am.optString("seriesTitle", "").trim();
                if (season < 0 && am.has("season")) season = am.optInt("season", -1);
                if (episode < 0 && am.has("episode")) episode = am.optInt("episode", -1);
            }
        }
        if (title.isEmpty() || "detected stream".equalsIgnoreCase(title)) return null;

        String collapseKey = sniffCollapseKey(title, seriesTitle, season, episode);
        synchronized (lock) {
            for (JSONObject o : sniffed) {
                boolean sameUrl = key.equals(canonicalUrl(o.optString("url")));
                boolean sameTitle = !collapseKey.isEmpty() && collapseKey.equals(
                        sniffCollapseKey(o.optString("title", ""), o.optString("seriesTitle", ""),
                                o.optInt("season", -1), o.optInt("episode", -1)));
                if (sameUrl || sameTitle) {
                    try {
                        o.put("title", safeName(title));
                        if (!sameUrl && ("hls".equals(k) && !"hls".equals(o.optString("kind")))) {
                            o.put("url", key);
                            o.put("kind", k);
                        }
                        if (!poster.isEmpty()) o.put("poster", poster);
                        if (!quality.isEmpty()) o.put("quality", quality);
                        if (!seriesTitle.isEmpty()) o.put("seriesTitle", seriesTitle);
                        if (season >= 0) o.put("season", season);
                        if (episode >= 0) o.put("episode", episode);
                        if (size > 0) {
                            o.put("size", size);
                            o.put("sizeHuman", human(size));
                        }
                        if (p.has("qualities")) o.put("qualities", p.optJSONArray("qualities"));
                        if (!p.optString("ref", "").isEmpty()) o.put("ref", p.optString("ref", ""));
                        if (p.has("headers") && p.optJSONObject("headers") != null) o.put("headers", p.optJSONObject("headers"));
                        o.put("lastSeen", System.currentTimeMillis());
                    } catch (Exception ignored) {}
                    return o;
                }
            }
            try {
                JSONObject o = new JSONObject();
                o.put("id", UUID.randomUUID().toString().replace("-", "").substring(0, 16));
                o.put("url", key);
                o.put("title", safeName(title));
                o.put("kind", k);
                o.put("type", type);
                o.put("size", size);
                o.put("sizeHuman", size > 0 ? human(size) : "");
                o.put("poster", poster);
                o.put("quality", quality.isEmpty() ? "Auto" : quality);
                if (p.has("qualities")) o.put("qualities", p.optJSONArray("qualities"));
                o.put("ref", p.optString("ref", ""));
                if (p.has("headers") && p.optJSONObject("headers") != null) o.put("headers", p.optJSONObject("headers"));
                if (season >= 0) o.put("season", season);
                if (episode >= 0) o.put("episode", episode);
                if (!seriesTitle.isEmpty()) o.put("seriesTitle", seriesTitle);
                o.put("page", p.optString("page", ""));
                o.put("adult", p.optBoolean("adult", false));
                o.put("ts", System.currentTimeMillis());
                o.put("lastSeen", System.currentTimeMillis());
                sniffed.add(0, o);
                while (sniffed.size() > 60) sniffed.remove(sniffed.size() - 1);
                return o;
            } catch (Exception ignored) {
                return null;
            }
        }
    }

    public JSONArray sniffList() {
        synchronized (lock) {
            JSONArray arr = new JSONArray();
            for (JSONObject o : sniffed) arr.put(o);
            return arr;
        }
    }

    public void clearSniff() {
        synchronized (lock) { sniffed.clear(); }
    }

    private static String hostOf(String url) {
        try { return new URL(url).getHost().toLowerCase(Locale.US); } catch (Exception e) { return ""; }
    }

    private HostThrottle throttleFor(String url) {
        String h = hostOf(url);
        if (h.isEmpty()) return null;
        HostThrottle ht = hostThrottles.get(h);
        if (ht == null) {
            HostThrottle fresh = new HostThrottle();
            ht = hostThrottles.putIfAbsent(h, fresh);
            if (ht == null) ht = fresh;
        }
        return ht;
    }

    private void markThrottled(String url, Item it, boolean wasProxy, long retryAfterMs) {
        HostThrottle ht = throttleFor(url);
        long wait = retryAfterMs > 0 ? retryAfterMs : 1500L;
        if (ht != null) {
            if (wasProxy) ht.bypassProxy = true;
            ht.cooldownUntil = Math.max(ht.cooldownUntil, System.currentTimeMillis() + wait);
        }
        if (wasProxy && it != null) it.bypassProxy = true;
    }

    private static long parseRetryAfterMs(HttpURLConnection c) {
        if (c == null) return 0L;
        String ra = c.getHeaderField("Retry-After");
        if (ra == null || ra.trim().isEmpty()) return 0L;
        try {
            long sec = Long.parseLong(ra.trim());
            if (sec > 0) return Math.min(15000L, Math.max(1500L, sec * 1000L));
        } catch (Exception ignored) {}
        return 0L;
    }

    private static long throttleBackoffMs(int attempt, long retryAfterMs) {
        long jitter = (long) (Math.random() * 450.0);
        if (retryAfterMs > 0) return retryAfterMs + jitter;
        return Math.min(12000L, 1500L * (1L << Math.max(0, attempt))) + jitter;
    }

    private static boolean sleepInterruptible(long ms, Item it, long gen) {
        if (ms <= 0) return true;
        long end = System.currentTimeMillis() + ms;
        while (System.currentTimeMillis() < end) {
            if (it != null && (it.paused || it.cancelled || (gen >= 0 && it.gen != gen))) return false;
            try { Thread.sleep(Math.min(100L, Math.max(10L, end - System.currentTimeMillis()))); }
            catch (InterruptedException ignored) { return false; }
        }
        return it == null || (!it.paused && !it.cancelled && (gen < 0 || it.gen == gen));
    }

    private void waitHostCooldown(String url, Item it, long gen) {
        HostThrottle ht = throttleFor(url);
        if (ht == null) return;
        long rem = ht.cooldownUntil - System.currentTimeMillis();
        if (rem > 0) sleepInterruptible(Math.min(12000L, rem), it, gen);
    }

    private static boolean isErrorLikeBody(int code, String ct, String headText, long len) {
        if (code < 200 || code >= 400) return true;
        String h = headText == null ? "" : headText.replace("\uFEFF", "").trim();
        if (h.startsWith("#EXTM3U") || h.startsWith("#extm3u") || h.contains("<MPD")) return false;
        String lowCt = ct == null ? "" : ct.toLowerCase(Locale.US);
        if ((lowCt.contains("text/html") || lowCt.contains("application/json") || lowCt.contains("text/plain"))
                && (len <= 0 || len < 65536)) {
            return true;
        }
        if (len > 0 && len < 4096) {
            String lh = h.toLowerCase(Locale.US);
            if (lh.startsWith("<!doctype") || lh.startsWith("<html") || lh.startsWith("{\"")
                    || lh.contains("too many requests") || lh.contains("rate limit")
                    || lh.contains("access denied") || lh.contains("forbidden")) {
                return true;
            }
        }
        return false;
    }

    private static JSONObject sanitizeHeaders(JSONObject raw, String ref) {
        JSONObject out = new JSONObject();
        try {
            if (raw != null) {
                java.util.Iterator<String> ks = raw.keys();
                while (ks.hasNext()) {
                    String k = ks.next();
                    String val = raw.optString(k, "").trim();
                    if (val.isEmpty()) continue;
                    String lk = k.toLowerCase(Locale.US);
                    if ("referer".equals(lk)) out.put("referer", val);
                    else if ("origin".equals(lk)) out.put("origin", val);
                    else if ("cookie".equals(lk)) out.put("cookie", val);
                    else if ("user-agent".equals(lk) || "useragent".equals(lk)) out.put("userAgent", val);
                }
            }
            if (!out.has("referer") && ref != null && !ref.trim().isEmpty()) {
                out.put("referer", ref.trim());
            }
            if (!out.has("origin") && out.has("referer")) {
                try {
                    URL ru = new URL(out.getString("referer"));
                    int port = ru.getPort();
                    String orig = ru.getProtocol() + "://" + ru.getHost() + (port > 0 ? (":" + port) : "");
                    out.put("origin", orig);
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return out.length() > 0 ? out : null;
    }

    private HttpURLConnection openWithHeaders(String url, String ref, String range, boolean direct, JSONObject hdrs)
            throws IOException {
        String effRef = (ref != null && !ref.isEmpty()) ? ref : (hdrs != null ? hdrs.optString("referer", "") : "");
        HttpURLConnection c = net.open(url, effRef, range, direct);
        if (hdrs != null) {
            String ua = hdrs.optString("userAgent", "");
            if (!ua.isEmpty()) c.setRequestProperty("User-Agent", ua);
            String origin = hdrs.optString("origin", "");
            if (!origin.isEmpty()) c.setRequestProperty("Origin", origin);
            String cookie = hdrs.optString("cookie", "");
            if (!cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
            String hRef = hdrs.optString("referer", "");
            if (!hRef.isEmpty() && (effRef == null || effRef.isEmpty())) c.setRequestProperty("Referer", hRef);
        }
        return c;
    }

    private boolean maybeReResolve(Item it) {
        Resolver r = this.resolver;
        if (r == null || it == null || it.meta == null || it.reResolvedOnce) return false;
        it.reResolvedOnce = true;
        try {
            JSONObject fresh = r.resolve(it);
            if (fresh != null) {
                String nu = fresh.optString("url", "");
                if (nu.startsWith("http://") || nu.startsWith("https://")) {
                    it.url = nu;
                    String nr = fresh.optString("ref", "");
                    if (!nr.isEmpty()) it.ref = nr;
                    JSONObject nh = fresh.optJSONObject("headers");
                    if (nh != null) it.headers = sanitizeHeaders(nh, it.ref);
                    String nk = fresh.optString("kind", "");
                    if (!nk.isEmpty()) it.kind = nk;
                    it.bypassProxy = true;
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    private void pumpQueue() {
        List<Item> toRun = new ArrayList<>();
        synchronized (lock) {
            if (activeDownloads.size() >= MAX_CONCURRENT_DOWNLOADS) return;
            List<Item> queued = new ArrayList<>();
            for (Item it : items.values()) {
                if ("queued".equals(it.status) && !it.paused && !it.cancelled && !activeDownloads.contains(it.id)) {
                    queued.add(it);
                }
            }
            Collections.sort(queued, new java.util.Comparator<Item>() {
                @Override public int compare(Item a, Item b) {
                    return Long.compare(a.createdAt, b.createdAt);
                }
            });
            for (Item it : queued) {
                if (activeDownloads.size() + toRun.size() >= MAX_CONCURRENT_DOWNLOADS) break;
                activeDownloads.add(it.id);
                toRun.add(it);
            }
        }
        for (final Item task : toRun) {
            workers.submit(new Runnable() {
                @Override public void run() { DownloadManager.this.run(task); }
            });
        }
    }

    // ---------------------------------------------------------------- start

    public JSONObject start(JSONObject p) throws Exception {
        String url = p.optString("url", "").trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw new IllegalArgumentException("A http(s) stream URL is required");
        }
        String canonical = canonicalUrl(url);
        synchronized (lock) {
            for (Item it : items.values()) {
                if (canonical.equals(canonicalUrl(it.url))
                        && !"error".equals(it.status) && !"cancelled".equals(it.status)
                        && !"completed".equals(it.status) && !"done".equals(it.status)) {
                    return toJson(it);
                }
            }
        }

        // Probe headers + first 512 bytes BEFORE classifying/queueing!
        String explicitKind = p.optString("kind", "").toLowerCase(Locale.US);
        String ref = p.optString("ref", "");
        JSONObject reqHeaders = sanitizeHeaders(p.optJSONObject("headers"), ref);
        if (ref.isEmpty() && reqHeaders != null) ref = reqHeaders.optString("referer", "");
        ProbeResult pr = inspectStream(url, ref, explicitKind, reqHeaders);
        String resolvedUrl = (pr.url != null && !pr.url.isEmpty()) ? pr.url : url;
        JSONObject meta = p.optJSONObject("meta");
        if ((pr.throttled || pr.status == 429 || pr.status == 403) && meta != null && resolver != null) {
            Item tmp = new Item();
            tmp.url = resolvedUrl;
            tmp.ref = ref;
            tmp.headers = reqHeaders;
            tmp.kind = explicitKind;
            tmp.quality = p.optString("quality", "Auto");
            tmp.season = p.optInt("season", -1);
            tmp.episode = p.optInt("episode", -1);
            tmp.meta = meta;
            if (maybeReResolve(tmp)) {
                resolvedUrl = tmp.url;
                ref = tmp.ref;
                if (tmp.headers != null) reqHeaders = tmp.headers;
                pr = inspectStream(resolvedUrl, ref, tmp.kind, reqHeaders);
                if (pr.url != null && !pr.url.isEmpty()) resolvedUrl = pr.url;
            }
        }
        String resolvedKind = !"file".equals(pr.kind) ? pr.kind : (!explicitKind.isEmpty() ? explicitKind : guessKind(resolvedUrl, "", ""));
        if ("dash".equals(resolvedKind)) {
            throw new IllegalArgumentException("DASH downloads are not supported yet");
        }
        long optSize = p.optLong("size", 0);
        long safeTotal = "hls".equals(resolvedKind) ? 0L : (pr.total > 0 ? pr.total : (optSize >= 65536 ? optSize : 0L));

        synchronized (lock) {
            Item it = new Item();
            it.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            it.title = safeName(p.optString("title", "SuperBox download"));
            it.url = resolvedUrl;
            it.kind = "hls".equals(resolvedKind) ? "hls" : ("audio".equals(resolvedKind) ? "audio" : "mp4");
            it.type = pr.type;
            it.ranges = pr.ranges;
            it.total = safeTotal;
            it.ref = ref;
            it.headers = reqHeaders;
            it.page = p.optString("page", "");
            it.poster = p.optString("poster", "");
            it.quality = p.optString("quality", "Auto");
            it.adult = p.optBoolean("adult", false);
            it.maxConnections = p.optInt("maxConnections", 0);
            it.season = p.optInt("season", -1);
            it.episode = p.optInt("episode", -1);
            it.seriesTitle = p.optString("seriesTitle", "");
            it.meta = meta;
            JSONArray qa = p.optJSONArray("qualities");
            if (qa != null) {
                for (int i = 0; i < qa.length(); i++) {
                    String qv = qa.optString(i, "");
                    if (!qv.isEmpty()) it.qualities.add(qv);
                }
            }
            it.status = "queued";
            it.createdAt = System.currentTimeMillis();
            it.updatedAt = it.createdAt;
            items.put(it.id, it);
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public JSONObject startReading(JSONObject p) throws Exception {
        if (p == null) throw new IllegalArgumentException("payload required");
        JSONArray pagesArr = p.optJSONArray("pages");
        if (pagesArr == null || pagesArr.length() == 0) {
            throw new IllegalArgumentException("Reading pages list is required");
        }
        String chapterId = p.optString("chapterId", "").trim();
        String seriesTitle = p.optString("seriesTitle", "").trim();
        String title = safeName(p.optString("title", !seriesTitle.isEmpty() ? seriesTitle : "Chapter"));
        synchronized (lock) {
            for (Item it : items.values()) {
                if ("reading".equals(it.kind)
                        && !chapterId.isEmpty() && chapterId.equals(it.chapterId)
                        && !"error".equals(it.status) && !"cancelled".equals(it.status)
                        && !"completed".equals(it.status) && !"done".equals(it.status)) {
                    return toJson(it);
                }
            }
            Item it = new Item();
            it.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            it.title = title;
            it.url = p.optString("url", chapterId.isEmpty() ? title : chapterId);
            it.kind = "reading";
            it.type = "application/json";
            it.source = p.optString("source", "");
            it.ref = p.optString("ref", "");
            it.headers = sanitizeHeaders(p.optJSONObject("headers"), it.ref);
            it.poster = p.optString("poster", "");
            it.adult = p.optBoolean("adult", false);
            it.seriesTitle = seriesTitle;
            it.readingSeriesId = p.optString("seriesId", "");
            it.chapterId = chapterId;
            it.chapterTitle = p.optString("chapterTitle", "");
            it.meta = p.optJSONObject("meta");
            for (int i = 0; i < pagesArr.length(); i++) {
                String u = pagesArr.optString(i, "").trim();
                if (u.startsWith("http://") || u.startsWith("https://")) it.pages.add(u);
            }
            if (it.pages.isEmpty()) throw new IllegalArgumentException("No valid page URLs");
            it.segments = it.pages.size();
            it.doneSegs = new boolean[it.pages.size()];
            it.status = "queued";
            it.createdAt = System.currentTimeMillis();
            it.updatedAt = it.createdAt;
            items.put(it.id, it);
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public JSONObject startBook(JSONObject p) throws Exception {
        if (p == null) throw new IllegalArgumentException("payload required");
        String url = p.optString("url", "").trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw new IllegalArgumentException("Book URL is required");
        }
        String src = p.optString("source", "pdfroom").trim();
        String fmt = p.optString("format", "pdf").trim().toLowerCase(Locale.US);
        if (fmt.isEmpty()) fmt = "pdf";
        String title = safeName(p.optString("title", "Book"));
        boolean adult = p.optBoolean("adult", false);
        JSONObject check = new JSONObject();
        check.put("title", title);
        check.put("url", url);
        check.put("slug", BooksBridge.extractSlug(url));
        check.put("adult", adult);
        if (BooksBridge.isAdultEntry(check)) adult = true;

        String canonical = canonicalUrl(url);
        synchronized (lock) {
            for (Item it : items.values()) {
                if ("book".equals(it.kind) && canonical.equals(canonicalUrl(it.url))
                        && !"error".equals(it.status) && !"cancelled".equals(it.status)
                        && !"completed".equals(it.status) && !"done".equals(it.status)) {
                    return toJson(it);
                }
            }
            Item it = new Item();
            it.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            it.title = title;
            it.url = url;
            it.kind = "book";
            it.format = "epub".equals(fmt) ? "epub" : "pdf";
            it.type = "epub".equals(it.format) ? "application/epub+zip" : "application/pdf";
            it.source = src;
            it.ref = p.optString("ref", "");
            it.poster = p.optString("poster", "");
            it.adult = adult;
            it.meta = p.optJSONObject("meta");
            it.status = "queued";
            it.createdAt = System.currentTimeMillis();
            it.updatedAt = it.createdAt;
            items.put(it.id, it);
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public JSONObject startTorrentDownload(JSONObject p) throws Exception {
        if (p == null) throw new IllegalArgumentException("payload required");
        String magnet = p.optString("magnet", "").trim();
        String torrentUrl = p.optString("torrentUrl", "").trim();
        String url = p.optString("url", "").trim();
        String infohash = TorrentNormalize.normalizeInfohash(p.optString("infohash", ""));
        if (infohash.isEmpty() && !magnet.isEmpty()) {
            infohash = TorrentNormalize.extractHashFromMagnet(magnet);
        }
        String srcUrl = !magnet.isEmpty() ? magnet
                : (!torrentUrl.isEmpty() ? torrentUrl
                : (!url.isEmpty() ? url
                : (!infohash.isEmpty() ? TorrentNormalize.buildMagnet(infohash, p.optString("title", "Torrent"), null) : "")));
        if (srcUrl.isEmpty()) throw new IllegalArgumentException("Magnet link, torrent URL, or infohash is required");
        int fileIdx = p.optInt("fileIdx", -1);
        synchronized (lock) {
            for (Item it : items.values()) {
                if ("torrent".equals(it.kind)
                        && ((!infohash.isEmpty() && infohash.equalsIgnoreCase(it.infohash) && it.fileIdx == fileIdx)
                            || srcUrl.equals(it.url))
                        && !"error".equals(it.status) && !"cancelled".equals(it.status)
                        && !"completed".equals(it.status) && !"done".equals(it.status)) {
                    return toJson(it);
                }
            }
            Item it = new Item();
            it.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            it.title = safeName(p.optString("title", "Torrent download"));
            it.url = srcUrl;
            it.kind = "torrent";
            it.type = "video/mp4";
            it.infohash = infohash;
            it.fileIdx = fileIdx;
            it.format = p.optString("format", "");
            it.total = Math.max(0L, p.optLong("size", 0L));
            it.poster = p.optString("poster", "");
            it.quality = p.optString("quality", "Auto");
            it.adult = p.optBoolean("adult", false);
            it.season = p.optInt("season", -1);
            it.episode = p.optInt("episode", -1);
            it.seriesTitle = p.optString("seriesTitle", "");
            it.meta = p.optJSONObject("meta");
            it.status = "queued";
            it.createdAt = System.currentTimeMillis();
            it.updatedAt = it.createdAt;
            items.put(it.id, it);
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public JSONObject probeForPicker(JSONObject p) {
        JSONObject out = new JSONObject();
        try {
            String url = p == null ? "" : p.optString("url", "").trim();
            String ref = p == null ? "" : p.optString("ref", "").trim();
            String hint = p == null ? "" : p.optString("kind", "").trim();
            JSONObject hdrs = sanitizeHeaders(p == null ? null : p.optJSONObject("headers"), ref);
            if (ref.isEmpty() && hdrs != null) ref = hdrs.optString("referer", "");
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                out.put("ok", false);
                out.put("error", "A http(s) stream URL is required");
                out.put("variants", new JSONArray());
                return out;
            }
            ProbeResult pr = inspectStream(url, ref, hint, hdrs);
            JSONArray variants = new JSONArray();
            int duration = 0;
            String useUrl = (pr.url != null && !pr.url.isEmpty()) ? pr.url : url;
            if ("hls".equals(pr.kind)) {
                Item dummy = new Item();
                dummy.url = useUrl;
                dummy.ref = ref;
                dummy.headers = hdrs;
                try {
                    String body = trimBom(fetchText(dummy, useUrl, true));
                    if (body.contains("#EXT-X-STREAM-INF")) {
                        MasterPlaylistInfo master = parseMasterPlaylist(body, useUrl);
                        if (!master.variants.isEmpty()) {
                            try {
                                String vBody = trimBom(fetchText(dummy, master.variants.get(0).url, true));
                                duration = parseMediaPlaylist(vBody, master.variants.get(0).url).duration;
                            } catch (Exception ignored) {}
                            for (VariantInfo v : master.variants) {
                                JSONObject vo = new JSONObject();
                                vo.put("url", v.url);
                                vo.put("label", v.label);
                                vo.put("bandwidth", v.bw);
                                vo.put("height", v.label.endsWith("p") ? parseLong(v.label.replace("p", ""), 0) : 0);
                                vo.put("format", "HLS");
                                vo.put("kind", "hls");
                                vo.put("resolution", v.resolution == null ? "" : v.resolution);
                                long estSize = (duration > 0 && v.bw > 0) ? (v.bw / 8L) * duration : 0L;
                                vo.put("size", estSize);
                                vo.put("sizeHuman", estSize > 0 ? "~" + human(estSize) : "");
                                variants.put(vo);
                            }
                        }
                    } else if (body.contains("#EXTM3U")) {
                        duration = parseMediaPlaylist(body, useUrl).duration;
                        JSONObject vo = new JSONObject();
                        vo.put("url", useUrl);
                        vo.put("label", "Auto");
                        vo.put("format", "HLS");
                        vo.put("kind", "hls");
                        vo.put("size", 0L);
                        vo.put("sizeHuman", "");
                        variants.put(vo);
                    }
                } catch (Exception ignored) {}
            } else if (pr.status >= 200 && pr.status < 400) {
                JSONObject vo = new JSONObject();
                vo.put("url", useUrl);
                vo.put("label", p != null && !p.optString("quality", "").isEmpty() ? p.optString("quality") : "Original");
                vo.put("format", pr.kind.toUpperCase(Locale.US));
                vo.put("kind", "audio".equals(pr.kind) ? "audio" : "mp4");
                vo.put("size", pr.total);
                vo.put("sizeHuman", pr.total > 0 ? human(pr.total) : "");
                variants.put(vo);
            }
            out.put("ok", pr.status >= 200 && pr.status < 400);
            out.put("status", pr.status);
            out.put("throttled", pr.throttled);
            out.put("kind", pr.kind);
            out.put("url", useUrl);
            out.put("total", pr.total);
            out.put("totalHuman", pr.total > 0 ? human(pr.total) : "");
            out.put("duration", duration);
            out.put("variants", variants);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", String.valueOf(e.getMessage()));
                out.put("variants", new JSONArray());
            } catch (Exception ignored) {}
        }
        return out;
    }

    public JSONObject pause(String id) {
        Item it = find(id);
        if (it == null) return null;
        it.paused = true;
        it.gen++;
        it.activeWorkers = 0;
        activeDownloads.remove(it.id);
        it.abortAll();
        synchronized (lock) {
            if ("downloading".equals(it.status) || "queued".equals(it.status)) it.status = "paused";
            it.speed = 0;
            it.eta = 0;
            it.updatedAt = System.currentTimeMillis();
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public JSONObject resume(String id) {
        Item it = find(id);
        if (it == null) return null;
        if ("completed".equals(it.status) || "done".equals(it.status) || "downloading".equals(it.status)) {
            return toJson(it);
        }
        it.paused = false;
        it.cancelled = false;
        it.reResolvedOnce = false;
        it.error = "";
        it.status = "queued";
        synchronized (lock) { persist(true); }
        pumpQueue();
        return toJson(it);
    }

    public JSONArray pauseAll() {
        JSONArray out = new JSONArray();
        List<String> ids = new ArrayList<>();
        synchronized (lock) {
            for (Item it : items.values()) {
                if ("downloading".equals(it.status) || "queued".equals(it.status)) ids.add(it.id);
            }
        }
        for (String id : ids) {
            JSONObject r = pause(id);
            if (r != null) out.put(r);
        }
        return out;
    }

    public JSONArray resumeAll() {
        JSONArray out = new JSONArray();
        List<String> ids = new ArrayList<>();
        synchronized (lock) {
            for (Item it : items.values()) {
                if ("paused".equals(it.status) || "error".equals(it.status)) ids.add(it.id);
            }
        }
        for (String id : ids) {
            JSONObject r = resume(id);
            if (r != null) out.put(r);
        }
        return out;
    }

    public JSONObject cancel(String id) {
        Item it = find(id);
        if (it == null) return null;
        it.paused = true;
        it.cancelled = true;
        it.gen++;
        it.activeWorkers = 0;
        activeDownloads.remove(it.id);
        it.abortAll();
        synchronized (lock) {
            it.status = "cancelled";
            it.speed = 0;
            it.eta = 0;
            it.updatedAt = System.currentTimeMillis();
            persist(true);
            JSONObject out = toJson(it);
            pumpQueue();
            return out;
        }
    }

    public boolean delete(String id) {
        Item it = find(id);
        if (it == null) return false;
        it.paused = true;
        it.cancelled = true;
        it.gen++;
        activeDownloads.remove(it.id);
        it.abortAll();
        synchronized (lock) {
            items.remove(it.id);
            deleteTree(new File(root, it.id));
            persist(true);
            pumpQueue();
        }
        return true;
    }

    private Item find(String id) {
        synchronized (lock) { return items.get(String.valueOf(id)); }
    }

    // ---------------------------------------------------------------- run

    private void run(Item it) {
        activeDownloads.add(it.id);
        final long myGen = ++it.gen;
        try {
            refreshInterfaces(false);
            synchronized (cachedInterfaces) {
                it.interfaces.clear();
                it.interfaces.addAll(cachedInterfaces);
            }
            setStatus(it, "downloading");
            cachePoster(it);
            if ("hls".equals(it.kind)) {
                downloadHls(it, myGen);
            } else if ("reading".equals(it.kind)) {
                downloadReading(it, myGen);
            } else if ("book".equals(it.kind)) {
                downloadBook(it, myGen);
            } else if ("torrent".equals(it.kind)) {
                downloadTorrent(it, myGen);
            } else {
                if (it.total <= 0) {
                    ProbeResult pr = inspectStream(it.url, it.ref, it.kind, it.headers);
                    if ("hls".equals(pr.kind)) {
                        it.kind = "hls";
                        downloadHls(it, myGen);
                    } else {
                        it.total = pr.total;
                        it.ranges = pr.ranges;
                        it.type = pr.type;
                        downloadDirect(it, myGen);
                    }
                } else {
                    downloadDirect(it, myGen);
                }
            }
            if (it.gen != myGen || it.cancelled || it.paused) return;
            cachePoster(it);
            synchronized (lock) {
                it.status = "completed";
                it.speed = 0;
                it.eta = 0;
                it.activeWorkers = 0;
                if (it.total <= 0 && it.received > 0) it.total = it.received;
                else if (it.total > 0) it.received = Math.max(it.received, it.total);
                it.updatedAt = System.currentTimeMillis();
                persist(true);
            }
        } catch (Exception e) {
            if (it.gen != myGen) return;
            if (it.paused || it.cancelled) {
                setStatus(it, it.cancelled ? "cancelled" : "paused");
                return;
            }
            String msg = String.valueOf(e.getMessage());
            synchronized (lock) {
                it.status = "error";
                it.error = msg.substring(0, Math.min(280, msg.length()));
                it.speed = 0;
                it.eta = 0;
                it.activeWorkers = 0;
                it.updatedAt = System.currentTimeMillis();
                persist(true);
            }
            Log.w(TAG, "download " + it.id + " failed: " + msg);
        } finally {
            activeDownloads.remove(it.id);
            pumpQueue();
        }
    }

    private void setStatus(Item it, String status) {
        synchronized (lock) {
            it.status = status;
            it.activeWorkers = 0;
            it.speed = 0;
            it.updatedAt = System.currentTimeMillis();
            persist(true);
        }
    }

    private void cachePoster(Item it) {
        if (it.poster == null || it.poster.isEmpty() || !it.localPoster.isEmpty()) return;
        if (!it.poster.startsWith("http://") && !it.poster.startsWith("https://")) return;
        try {
            byte[] b = fetchBytes(it, it.poster, true, 8 * 1024 * 1024);
            if (b.length > 256) {
                String low = it.poster.toLowerCase(Locale.US);
                String ext = low.contains(".png") ? ".png" : (low.contains(".webp") ? ".webp" : ".jpg");
                writeFile(new File(new File(root, it.id), "poster" + ext), b);
                it.localPoster = "/offline/" + it.id + "/poster" + ext;
            }
        } catch (Exception ignored) {}
    }

    private void downloadReading(final Item it, final long myGen) throws Exception {
        if (it.pages.isEmpty()) throw new IOException("No reading pages queued");
        final File dir = new File(root, it.id);
        if (!dir.exists()) //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        final int count = it.pages.size();
        synchronized (lock) {
            if (it.doneSegs == null || it.doneSegs.length != count) {
                it.doneSegs = new boolean[count];
            }
            it.segments = count;
        }
        final String[] pageNames = new String[count];
        final AtomicInteger doneCount = new AtomicInteger(0);
        for (int i = 0; i < count; i++) {
            File[] existing = dir.listFiles();
            String prefix = String.format(Locale.US, "p%04d.", i);
            if (existing != null) {
                for (File f : existing) {
                    if (f.getName().startsWith(prefix) && f.length() > 128) {
                        pageNames[i] = f.getName();
                        it.doneSegs[i] = true;
                        doneCount.incrementAndGet();
                        break;
                    }
                }
            }
        }
        final int conc = targetConcurrency(it, 2, 4);
        final ExecutorService pool = Executors.newFixedThreadPool(conc);
        final AtomicReference<Exception> firstErr = new AtomicReference<>();
        final AtomicInteger cursor = new AtomicInteger(0);
        final long startAt = System.currentTimeMillis();
        final AtomicLong bytesSum = new AtomicLong(it.received);
        List<Future<?>> futs = new ArrayList<>();
        for (int w = 0; w < conc; w++) {
            futs.add(pool.submit(new Runnable() {
                @Override public void run() {
                    while (!it.paused && !it.cancelled && it.gen == myGen && firstErr.get() == null) {
                        int idx = cursor.getAndIncrement();
                        if (idx >= count) break;
                        if (it.doneSegs[idx] && pageNames[idx] != null) continue;
                        String pageUrl = it.pages.get(idx);
                        byte[] data = null;
                        Exception lastEx = null;
                        boolean[] lanes = new boolean[]{false, true};
                        for (boolean direct : lanes) {
                            try {
                                data = fetchBytes(it, pageUrl, direct, 24 * 1024 * 1024);
                                if (data != null && data.length > 64) break;
                            } catch (Exception ex) {
                                lastEx = ex;
                            }
                        }
                        if (data == null || data.length <= 64) {
                            firstErr.compareAndSet(null, lastEx != null ? lastEx : new IOException("Empty page " + idx));
                            return;
                        }
                        String ext = detectImageExt(pageUrl, data);
                        String fname = String.format(Locale.US, "p%04d%s", idx, ext);
                        try {
                            writeFile(new File(dir, fname), data);
                        } catch (IOException ioe) {
                            firstErr.compareAndSet(null, ioe);
                            return;
                        }
                        pageNames[idx] = fname;
                        it.doneSegs[idx] = true;
                        int d = doneCount.incrementAndGet();
                        long b = bytesSum.addAndGet(data.length);
                        long elapsed = Math.max(1L, System.currentTimeMillis() - startAt);
                        synchronized (lock) {
                            it.segmentsDone = d;
                            it.received = b;
                            it.speed = (b * 1000L) / elapsed;
                            it.activeWorkers = conc;
                            it.updatedAt = System.currentTimeMillis();
                            persist(false);
                        }
                    }
                }
            }));
        }
        try {
            for (Future<?> f : futs) f.get();
        } finally {
            pool.shutdownNow();
        }
        if (it.gen != myGen || it.paused || it.cancelled) return;
        if (firstErr.get() != null) throw firstErr.get();

        JSONObject manifest = new JSONObject();
        manifest.put("id", it.id);
        manifest.put("title", it.title);
        manifest.put("seriesTitle", it.seriesTitle);
        manifest.put("readingSeriesId", it.readingSeriesId);
        manifest.put("chapterId", it.chapterId);
        manifest.put("chapterTitle", it.chapterTitle);
        manifest.put("source", it.source);
        manifest.put("adult", it.adult);
        JSONArray pa = new JSONArray();
        for (String pn : pageNames) {
            if (pn != null) pa.put(pn);
        }
        manifest.put("pages", pa);
        writeFile(new File(dir, "manifest.json"), manifest.toString(2).getBytes(StandardCharsets.UTF_8));
        synchronized (lock) {
            it.segmentsDone = count;
            it.total = it.received;
            persist(true);
        }
    }

    private static String detectImageExt(String url, byte[] data) {
        if (data != null && data.length >= 12) {
            if ((data[0] & 0xff) == 0x89 && data[1] == 'P' && data[2] == 'N' && data[3] == 'G') return ".png";
            if (data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F'
                    && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P') return ".webp";
            if (data[0] == 'G' && data[1] == 'I' && data[2] == 'F') return ".gif";
        }
        String low = String.valueOf(url).toLowerCase(Locale.US).split("[?#]")[0];
        if (low.endsWith(".png")) return ".png";
        if (low.endsWith(".webp")) return ".webp";
        if (low.endsWith(".gif")) return ".gif";
        if (low.endsWith(".avif")) return ".avif";
        return ".jpg";
    }

    private void downloadBook(final Item it, final long myGen) throws Exception {
        if (booksBridge == null) throw new IOException("Books bridge not initialized");
        BooksBridge.FetchedBook fb = booksBridge.resolveAndFetchBook(
                it.source, it.url, it.format, it.title, it.adult);
        if (it.gen != myGen || it.paused || it.cancelled) return;
        File dir = new File(root, it.id);
        if (!dir.exists()) //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        String fmt = fb.format != null && !fb.format.isEmpty() ? fb.format : "pdf";
        synchronized (lock) {
            it.format = fmt;
            it.type = fb.mimeType;
            it.total = fb.bytes.length;
            it.received = fb.bytes.length;
        }
        writeFile(new File(dir, "media." + fmt), fb.bytes);
        if (fb.chapters != null && fb.chapters.length() > 0) {
            JSONObject cj = new JSONObject();
            cj.put("title", fb.title);
            cj.put("chapters", fb.chapters);
            writeFile(new File(dir, "chapters.json"), cj.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private void downloadTorrent(final Item it, final long myGen) throws Exception {
        if (torrentEngine == null) throw new IOException("Torrent engine not initialized");
        File dir = new File(root, it.id);
        if (!dir.exists()) //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        File dest = new File(dir, "media" + extFor(it));
        long written = torrentEngine.downloadToFile(
                it.url, it.infohash, it.fileIdx, it.season, it.episode, dest,
                new TorrentEngine.DownloadProgressCb() {
                    @Override public void onProgress(long done, long total, long rate, boolean stopped) {
                        synchronized (lock) {
                            it.received = done;
                            if (total > 0) it.total = total;
                            it.speed = rate;
                            it.activeWorkers = 1;
                            if (total > 0 && rate > 0) it.eta = Math.max(0L, (total - done) / rate);
                            it.updatedAt = System.currentTimeMillis();
                            if (System.currentTimeMillis() - it.lastPersistAt > 2500L) {
                                it.lastPersistAt = System.currentTimeMillis();
                                persist(false);
                            }
                        }
                    }
                });
        if (it.gen != myGen || it.paused || it.cancelled) return;
        synchronized (lock) {
            it.received = written > 0 ? written : dest.length();
            it.total = it.received;
        }
    }

    private int targetConcurrency(Item it, int minW, int maxW) {
        if (configSlowMode) return Math.min(2, maxW);
        int pref = it.maxConnections > 0 ? it.maxConnections : configMaxConnections;
        return clampInt(pref, minW, maxW);
    }

    private boolean preferDirect(String url, Item it) {
        HostThrottle ht = throttleFor(url);
        return (it != null && it.bypassProxy) || (ht != null && ht.bypassProxy);
    }

    private ProbeResult inspectStream(String url, String ref, String hint, JSONObject hdrs) {
        ProbeResult res = new ProbeResult();
        res.url = url;
        boolean skipProxy = preferDirect(url, null);
        boolean[] lanes = skipProxy ? new boolean[]{true} : new boolean[]{true, false};
        for (boolean direct : lanes) {
            for (int retry = 0; retry < 2; retry++) {
                HttpURLConnection c = null;
                try {
                    c = openWithHeaders(url, ref, "bytes=0-511", direct, hdrs);
                    c.setRequestProperty("Accept", "*/*");
                    int code = c.getResponseCode();
                    res.status = code;
                    if (c.getURL() != null) res.url = c.getURL().toString();
                    String ct = c.getHeaderField("Content-Type");
                    long ra = parseRetryAfterMs(c);
                    if (ra > res.retryAfterMs) res.retryAfterMs = ra;
                    if (code == 429 || code == 503 || code == 403) {
                        res.throttled = true;
                        markThrottled(url, null, !direct, ra);
                        if (!direct) break; // Immediately try direct
                        if (retry == 0 && code != 403) {
                            sleepInterruptible(throttleBackoffMs(0, ra > 0 ? ra : 1500L), null, -1);
                            continue;
                        }
                        break;
                    }
                    if (code < 200 || code >= 400) break;
                    long hdrTotal = 0L;
                    boolean hdrRanges = false;
                    String ar = c.getHeaderField("Accept-Ranges");
                    String cr = c.getHeaderField("Content-Range");
                    if (cr != null) {
                        int slash = cr.lastIndexOf('/');
                        if (slash >= 0) hdrTotal = parseLong(cr.substring(slash + 1), 0);
                        hdrRanges = true;
                    }
                    if (ar != null && ar.toLowerCase(Locale.US).contains("bytes")) hdrRanges = true;
                    if (code == 206) hdrRanges = true;
                    if (hdrTotal <= 0) {
                        long cl = parseLong(c.getHeaderField("Content-Length"), 0);
                        if (cl > 0) hdrTotal = cl;
                    }
                    String preview = "";
                    InputStream is = c.getInputStream();
                    if (is != null) {
                        byte[] head = readStreamPrefix(c, is, 512);
                        if (head.length > 0) {
                            preview = new String(head, StandardCharsets.UTF_8);
                        }
                    }
                    if (isErrorLikeBody(code, ct, preview, hdrTotal)) {
                        break;
                    }
                    if (ct != null) res.type = ct;
                    res.headText = preview;
                    res.ranges = hdrRanges;
                    if (hdrTotal > 0 && !(code == 200 && hdrTotal < 4096 && !preview.trim().startsWith("#EXTM3U"))) {
                        res.total = hdrTotal;
                    }
                    res.throttled = false;
                    res.kind = guessKind(res.url, res.type, res.headText);
                    if ("file".equals(res.kind) && hint != null && !hint.isEmpty() && !"file".equals(hint)) {
                        res.kind = hint;
                    }
                    return res;
                } catch (Exception ignored) {
                    if (retry == 0) continue;
                } finally {
                    if (c != null) try { c.disconnect(); } catch (Exception ignored) {}
                }
            }
        }
        res.kind = guessKind(res.url, res.type, res.headText);
        if ("file".equals(res.kind) && hint != null && !hint.isEmpty() && !"file".equals(hint)) {
            res.kind = hint;
        }
        return res;
    }

    // ---------------------------------------------------------- MP4 / Direct

    private ScheduledFuture<?> startProgressTicker(final Item it, final AtomicLong committed,
                                                     final ConcurrentHashMap<Integer, Long> liveMap,
                                                     final long totalHint, final int totalSegs, final long gen) {
        final long[] lastTick = new long[]{System.currentTimeMillis(), committed != null ? committed.get() : it.received};
        return tickerExec.scheduleAtFixedRate(new Runnable() {
            @Override public void run() {
                if (it.paused || it.cancelled || it.gen != gen) return;
                long rec;
                if (committed != null) {
                    long live = 0;
                    if (liveMap != null) {
                        for (Long v : liveMap.values()) if (v != null && v > 0) live += v;
                    }
                    rec = committed.get() + live;
                    if (totalHint > 0 && rec > totalHint) rec = totalHint;
                    it.received = rec;
                } else {
                    rec = it.received;
                }
                long nowMs = System.currentTimeMillis();
                double dt = (nowMs - lastTick[0]) / 1000.0;
                if (dt >= 0.4) {
                    long spd = (long) Math.max(0.0, (rec - lastTick[1]) / dt);
                    it.speed = spd;
                    if (spd > 1 && totalHint > 0) {
                        it.eta = Math.max(0L, Math.round((totalHint - rec) / (double) spd));
                    } else if (spd > 1 && totalSegs > 0 && it.segmentsDone > 0) {
                        long remSegs = Math.max(0, totalSegs - it.segmentsDone);
                        double avgSeg = rec / (double) Math.max(1, it.segmentsDone);
                        it.eta = Math.max(0L, Math.round((remSegs * avgSeg) / spd));
                    } else {
                        it.eta = 0L;
                    }
                    lastTick[0] = nowMs;
                    lastTick[1] = rec;
                    persist(false);
                }
            }
        }, 450L, 450L, TimeUnit.MILLISECONDS);
    }

    private void downloadSingleStream(Item it, File out, final long gen) throws Exception {
        it.maxWorkers = 1;
        it.activeWorkers = 1;
        Exception lastErr = null;
        ScheduledFuture<?> ticker = startProgressTicker(it, null, null, it.total, 0, gen);
        try {
            for (int attempt = 0; attempt < 5; attempt++) {
                if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
                boolean direct = preferDirect(it.url, it) || (attempt % 2 == 0);
                waitHostCooldown(it.url, it, gen);
                HttpURLConnection c = openWithHeaders(it.url, it.ref, null, direct, it.headers);
                it.conns.add(c);
                try {
                    int code = c.getResponseCode();
                    long ra = parseRetryAfterMs(c);
                    if (code == 429 || code == 503 || code == 403) {
                        markThrottled(it.url, it, !direct, ra);
                        lastErr = new ThrottleException(code, ra, !direct);
                        if (!direct) continue;
                        if (code == 403 || attempt >= 2) maybeReResolve(it);
                        sleepInterruptible(throttleBackoffMs(attempt, ra), it, gen);
                        continue;
                    }
                    if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
                    String ct = c.getHeaderField("Content-Type");
                    long cl = parseLong(c.getHeaderField("Content-Length"), 0);
                    if (ct != null && (ct.toLowerCase(Locale.US).contains("text/html") || ct.toLowerCase(Locale.US).contains("application/json"))
                            && (cl <= 0 || cl < 65536)) {
                        throw new IOException("Upstream returned non-video response");
                    }
                    if (cl > 0 && it.total <= 0 && cl >= 4096) it.total = cl;
                    it.received = 0;
                    try (InputStream raw = c.getInputStream();
                         InputStream in = wrapEncoding(c, raw);
                         FileOutputStream fo = new FileOutputStream(out)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
                            fo.write(buf, 0, n);
                            it.received += n;
                            persist(false);
                        }
                        fo.getFD().sync();
                    }
                    if (it.total <= 0 || it.total < it.received) it.total = it.received;
                    return;
                } catch (Exception e) {
                    lastErr = e;
                    if (it.paused || it.cancelled || it.gen != gen) throw e;
                    if (attempt < 4) sleepInterruptible(throttleBackoffMs(attempt, 0L), it, gen);
                } finally {
                    it.conns.remove(c);
                    try { c.disconnect(); } catch (Exception ignored) {}
                }
            }
            if (lastErr != null) throw lastErr;
        } finally {
            if (ticker != null) ticker.cancel(false);
            it.activeWorkers = 0;
        }
    }

    private void downloadDirect(Item it, final long gen) throws Exception {
        File dir = new File(root, it.id);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        final File out = new File(dir, "media" + extFor(it));
        if (it.total <= 0) {
            ProbeResult pr = inspectStream(it.url, it.ref, it.kind, it.headers);
            it.total = pr.total;
            it.ranges = pr.ranges;
        }
        if (it.total <= 0 || !it.ranges || it.total < MIN_PARALLEL_BYTES) {
            downloadSingleStream(it, out, gen);
            return;
        }

        final int chunkSize = it.total >= LARGE_THRESHOLD ? LARGE_CHUNK : DEFAULT_CHUNK;
        final int count = (int) ((it.total + chunkSize - 1) / chunkSize);
        if (it.chunks == null || it.chunks.length != count) {
            it.chunks = new boolean[count];
            it.received = 0;
        } else {
            long doneBytes = 0;
            for (int i = 0; i < count; i++) {
                if (it.chunks[i]) {
                    long s = (long) i * chunkSize;
                    doneBytes += Math.min(it.total - s, chunkSize);
                }
            }
            it.received = doneBytes;
        }

        final ConcurrentLinkedQueue<Integer> pending = new ConcurrentLinkedQueue<>();
        for (int i = 0; i < count; i++) if (!it.chunks[i]) pending.add(i);
        if (pending.isEmpty()) return;

        final RandomAccessFile raf = new RandomAccessFile(out, "rw");
        boolean fallbackSingle = false;
        ScheduledFuture<?> ticker = null;
        try {
            try { raf.setLength(it.total); } catch (Exception ignored) {}

            final int baseWorkers = clampInt(targetConcurrency(it, 1, 12), 1, count);
            final int maxCeiling = clampInt(configSlowMode ? 2 : Math.max(baseWorkers, 8), 1, count);
            it.maxWorkers = maxCeiling;
            final AtomicInteger curMax = new AtomicInteger(baseWorkers);
            final AtomicInteger consecOk = new AtomicInteger(0);
            final AtomicLong committedBytes = new AtomicLong(it.received);
            final ConcurrentHashMap<Integer, Long> inFlightLive = new ConcurrentHashMap<>();
            final ConcurrentHashMap<Integer, Map<Integer, HttpURLConnection>> inFlight = new ConcurrentHashMap<>();
            final Set<Integer> commits = Collections.newSetFromMap(new ConcurrentHashMap<Integer, Boolean>());
            final AtomicBoolean failed = new AtomicBoolean(false);
            final AtomicBoolean fallBackToSingle = new AtomicBoolean(false);
            final Exception[] firstErr = new Exception[1];
            final AtomicInteger activeWorkers = new AtomicInteger(0);
            ticker = startProgressTicker(it, committedBytes, inFlightLive, it.total, 0, gen);

            int poolSize = Math.min(maxCeiling, count);
            List<Future<?>> futures = new ArrayList<>();
            for (int w = 0; w < poolSize; w++) {
                final int wid = w;
                futures.add(workers.submit(new Runnable() {
                    @Override public void run() {
                        while (!failed.get() && !fallBackToSingle.get() && !it.paused && !it.cancelled && it.gen == gen) {
                            Integer idxObj = pending.poll();
                            boolean isRace = false;
                            if (idxObj == null) {
                                List<Integer> stragglers = new ArrayList<>();
                                for (Map.Entry<Integer, Map<Integer, HttpURLConnection>> en : inFlight.entrySet()) {
                                    int k = en.getKey();
                                    if (!commits.contains(k) && !it.chunks[k] && en.getValue().size() < 2) {
                                        stragglers.add(k);
                                    }
                                }
                                if (!stragglers.isEmpty() && stragglers.size() <= TAIL_RACE_THRESHOLD) {
                                    idxObj = stragglers.get(wid % stragglers.size());
                                    isRace = true;
                                }
                            }
                            if (idxObj == null) break;
                            final int idx = idxObj;
                            if (it.chunks[idx] || commits.contains(idx)) continue;

                            if (wid >= curMax.get() && !isRace) {
                                pending.add(idx);
                                if (!sleepInterruptible(250L, it, gen)) break;
                                continue;
                            }

                            Map<Integer, HttpURLConnection> raceMap = inFlight.get(idx);
                            if (raceMap == null) {
                                Map<Integer, HttpURLConnection> fresh = new ConcurrentHashMap<>();
                                raceMap = inFlight.putIfAbsent(idx, fresh);
                                if (raceMap == null) raceMap = fresh;
                            }
                            activeWorkers.incrementAndGet();
                            it.activeWorkers = activeWorkers.get();

                            boolean ok = false;
                            Exception lastEx = null;
                            for (int attempt = 0; attempt < 5; attempt++) {
                                if (failed.get() || fallBackToSingle.get() || it.paused || it.cancelled || it.gen != gen || commits.contains(idx)) {
                                    break;
                                }
                                boolean direct = preferDirect(it.url, it) || attempt != 1;
                                waitHostCooldown(it.url, it, gen);
                                try {
                                    inFlightLive.put(idx, 0L);
                                    byte[] buf = fetchChunk(it, idx, chunkSize, direct, wid, raceMap, inFlightLive);
                                    if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
                                    if (commits.add(idx)) {
                                        synchronized (raf) {
                                            raf.seek((long) idx * chunkSize);
                                            raf.write(buf);
                                        }
                                        synchronized (lock) {
                                            if (!it.chunks[idx]) {
                                                it.chunks[idx] = true;
                                                it.received = Math.max(it.received, committedBytes.addAndGet(buf.length));
                                            }
                                        }
                                        inFlightLive.remove(idx);
                                        for (Map.Entry<Integer, HttpURLConnection> rEn : raceMap.entrySet()) {
                                            if (rEn.getKey() != wid) {
                                                try { rEn.getValue().disconnect(); } catch (Exception ignored) {}
                                            }
                                        }
                                        if (consecOk.incrementAndGet() >= 8 && curMax.get() < maxCeiling) {
                                            curMax.incrementAndGet();
                                            consecOk.set(0);
                                        }
                                        persist(false);
                                    }
                                    ok = true;
                                    break;
                                } catch (Exception e) {
                                    lastEx = e;
                                    if (commits.contains(idx)) { ok = true; break; }
                                    if ("SERVER_IGNORED_RANGE".equals(e.getMessage())) {
                                        fallBackToSingle.set(true);
                                        break;
                                    }
                                    if (e instanceof ThrottleException) {
                                        ThrottleException te = (ThrottleException) e;
                                        markThrottled(it.url, it, te.fromProxy, te.retryAfterMs);
                                        curMax.set(Math.max(1, curMax.get() / 2));
                                        consecOk.set(0);
                                        if (te.fromProxy) continue;
                                        if (te.code == 403 || attempt >= 2) maybeReResolve(it);
                                        if (!sleepInterruptible(throttleBackoffMs(attempt, te.retryAfterMs), it, gen)) break;
                                        continue;
                                    }
                                    if (!sleepInterruptible(throttleBackoffMs(attempt, 0L), it, gen)) break;
                                }
                            }

                            raceMap.remove(wid);
                            if (raceMap.isEmpty()) {
                                inFlight.remove(idx);
                                inFlightLive.remove(idx);
                            }
                            it.activeWorkers = Math.max(0, activeWorkers.decrementAndGet());

                            if (!ok && !fallBackToSingle.get() && !commits.contains(idx) && !isRace
                                    && !it.paused && !it.cancelled && it.gen == gen) {
                                if (!failed.getAndSet(true)) firstErr[0] = lastEx;
                                break;
                            }
                        }
                    }
                }));
            }

            for (Future<?> f : futures) {
                try { f.get(); } catch (Exception ignored) {}
            }
            if (fallBackToSingle.get()) fallbackSingle = true;
            else if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
            else if (failed.get() && firstErr[0] != null) throw firstErr[0];
        } finally {
            if (ticker != null) ticker.cancel(false);
            it.activeWorkers = 0;
            try { raf.close(); } catch (Exception ignored) {}
            persist(true);
        }

        if (fallbackSingle) {
            downloadSingleStream(it, out, gen);
        }
    }

    private byte[] fetchChunk(Item it, int index, int chunkSize, boolean direct,
                              int wid, Map<Integer, HttpURLConnection> raceMap,
                              ConcurrentHashMap<Integer, Long> liveMap) throws Exception {
        long start = (long) index * chunkSize;
        long end = Math.min(it.total - 1, start + chunkSize - 1);
        int want = (int) (end - start + 1);
        HttpURLConnection c = openWithHeaders(it.url, it.ref, "bytes=" + start + "-" + end, direct, it.headers);
        it.conns.add(c);
        raceMap.put(wid, c);
        try {
            int code = c.getResponseCode();
            if (code == 200 && it.total > want) {
                throw new IOException("SERVER_IGNORED_RANGE");
            }
            if (code == 429 || code == 503 || code == 403 || code == 410) {
                throw new ThrottleException(code, parseRetryAfterMs(c), !direct);
            }
            if (code != 200 && code != 206) throw new IOException("HTTP " + code);
            try (InputStream raw = new BufferedInputStream(c.getInputStream(), 65536);
                 InputStream in = wrapEncoding(c, raw)) {
                byte[] buf = new byte[want];
                int off = 0;
                while (off < want) {
                    if (it.paused || it.cancelled) throw new IOException("paused");
                    int n = in.read(buf, off, want - off);
                    if (n < 0) break;
                    off += n;
                    if (liveMap != null) {
                        Long cur = liveMap.get(index);
                        if (cur == null || off > cur) liveMap.put(index, (long) off);
                    }
                }
                if (off < want) throw new IOException("short range " + off + "/" + want);
                return buf;
            }
        } finally {
            raceMap.remove(wid);
            it.conns.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    // ---------------------------------------------------------------- hls

    private static MasterPlaylistInfo parseMasterPlaylist(String body, String masterUrl) {
        MasterPlaylistInfo info = new MasterPlaylistInfo();
        String[] lines = body.split("\\r?\\n");
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i].trim();
            if (line.startsWith("#EXT-X-MEDIA")) {
                String type = attr(line, "TYPE");
                String uri = attr(line, "URI");
                if ("AUDIO".equalsIgnoreCase(type) && !uri.isEmpty()) {
                    AudioRendition ar = new AudioRendition();
                    ar.group = attr(line, "GROUP-ID");
                    ar.isDefault = "YES".equalsIgnoreCase(attr(line, "DEFAULT"))
                            || "YES".equalsIgnoreCase(attr(line, "AUTOSELECT"));
                    ar.url = resolve(masterUrl, uri);
                    info.audios.add(ar);
                }
                continue;
            }
            if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
            long bw = parseLong(attr(line, "BANDWIDTH"), parseLong(attr(line, "AVERAGE-BANDWIDTH"), 0));
            String res = attr(line, "RESOLUTION");
            String label = "Auto";
            if (!res.isEmpty() && res.contains("x")) {
                label = res.substring(res.indexOf('x') + 1) + "p";
            } else if (bw > 0) {
                label = (bw / 1000) + "k";
            }
            int j = i + 1;
            while (j < lines.length && (lines[j].trim().isEmpty() || lines[j].trim().startsWith("#"))) j++;
            if (j >= lines.length) continue;
            VariantInfo vi = new VariantInfo();
            vi.bw = bw;
            vi.label = label;
            vi.resolution = res;
            vi.audioGroup = attr(line, "AUDIO");
            vi.url = resolve(masterUrl, lines[j].trim());
            info.variants.add(vi);
        }
        Collections.sort(info.variants, new java.util.Comparator<VariantInfo>() {
            @Override public int compare(VariantInfo a, VariantInfo b) {
                return Long.compare(b.bw, a.bw);
            }
        });
        return info;
    }

    private static ByteRangeSpec parseByteRangeSpec(String rawSpec, long nextCursor) {
        if (rawSpec == null) return new ByteRangeSpec("", nextCursor);
        String s = rawSpec.trim();
        int at = s.indexOf('@');
        long len = at >= 0 ? parseLong(s.substring(0, at), 0L) : parseLong(s, 0L);
        long start = at >= 0 ? parseLong(s.substring(at + 1), nextCursor) : nextCursor;
        if (len <= 0) return new ByteRangeSpec("", start);
        long end = start + len - 1;
        return new ByteRangeSpec("bytes=" + start + "-" + end, end + 1);
    }

    private static ParsedPlaylist parseMediaPlaylist(String body, String base) {
        ParsedPlaylist p = new ParsedPlaylist();
        int seq = 0;
        String keyUri = null;
        String keyIv = "";
        String pendingRange = null;
        long nextRangeOffset = 0L;
        String[] lines = body.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-MEDIA-SEQUENCE")) {
                int colon = line.indexOf(':');
                if (colon > 0) seq = (int) parseLong(line.substring(colon + 1), seq);
                continue;
            }
            if (line.startsWith("#EXT-X-KEY")) {
                String method = attr(line, "METHOD");
                keyUri = "NONE".equalsIgnoreCase(method) ? null : resolve(base, attr(line, "URI"));
                keyIv = attr(line, "IV");
                continue;
            }
            if (line.startsWith("#EXT-X-MAP")) {
                p.mapUri = resolve(base, attr(line, "URI"));
                String mr = attr(line, "BYTERANGE");
                if (!mr.isEmpty()) p.mapRange = parseByteRangeSpec(mr, 0L).range;
                continue;
            }
            if (line.startsWith("#EXT-X-BYTERANGE")) {
                int colon = line.indexOf(':');
                ByteRangeSpec br = parseByteRangeSpec(colon >= 0 ? line.substring(colon + 1) : "", nextRangeOffset);
                pendingRange = br.range.isEmpty() ? null : br.range;
                nextRangeOffset = br.next;
                continue;
            }
            if (line.startsWith("#EXTINF")) {
                try {
                    int c = line.indexOf(':');
                    int comma = line.indexOf(',', c);
                    double d = Double.parseDouble(line.substring(c + 1, comma > 0 ? comma : line.length()));
                    p.duration += (int) Math.round(d);
                    p.durs.add(line);
                } catch (Exception ignored) { p.durs.add("#EXTINF:4,"); }
                continue;
            }
            if (line.startsWith("#EXT-X-ENDLIST")) { p.endList = true; continue; }
            if (line.startsWith("#")) continue;
            SegmentJob j = new SegmentJob();
            j.seq = seq++;
            j.url = resolve(base, line);
            j.keyUri = keyUri;
            j.keyIv = keyIv;
            j.byteRange = pendingRange;
            pendingRange = null;
            p.segs.add(j);
        }
        return p;
    }

    private void downloadHls(Item it, final long gen) throws Exception {
        File dir = new File(root, it.id);
        File segDir = new File(dir, "segments");
        //noinspection ResultOfMethodCallIgnored
        segDir.mkdirs();

        String playlistUrl = it.url;
        FetchTextRes pRes = fetchTextWithUrl(it, playlistUrl, false);
        if (pRes.finalUrl != null && !pRes.finalUrl.isEmpty()) playlistUrl = pRes.finalUrl;
        String body = trimBom(pRes.text);
        if (!body.contains("#EXTM3U")) throw new IOException("Not an HLS playlist");

        String audioPlaylistUrl = "";
        if (body.contains("#EXT-X-STREAM-INF")) {
            MasterPlaylistInfo master = parseMasterPlaylist(body, playlistUrl);
            if (!master.variants.isEmpty()) {
                it.qualities.clear();
                for (VariantInfo v : master.variants) {
                    if (!it.qualities.contains(v.label)) it.qualities.add(v.label);
                }
                VariantInfo chosen = master.variants.get(0);
                if (it.quality != null && !it.quality.isEmpty() && !"Auto".equalsIgnoreCase(it.quality)) {
                    for (VariantInfo v : master.variants) {
                        if (it.quality.equalsIgnoreCase(v.label)) { chosen = v; break; }
                    }
                }
                playlistUrl = chosen.url;
                it.quality = chosen.label;
                it.variant = chosen.resolution;
                if (chosen.audioGroup != null && !chosen.audioGroup.isEmpty()) {
                    for (AudioRendition ar : master.audios) {
                        if (chosen.audioGroup.equals(ar.group)) {
                            audioPlaylistUrl = ar.url;
                            if (ar.isDefault) break;
                        }
                    }
                }
                FetchTextRes vRes = fetchTextWithUrl(it, playlistUrl, false);
                if (vRes.finalUrl != null && !vRes.finalUrl.isEmpty()) playlistUrl = vRes.finalUrl;
                body = trimBom(vRes.text);
            }
        }

        ParsedPlaylist videoPl = parseMediaPlaylist(body, playlistUrl);
        if (videoPl.segs.isEmpty()) throw new IOException("The playlist has no segments");

        ParsedPlaylist audioPl = null;
        if (!audioPlaylistUrl.isEmpty()) {
            try {
                FetchTextRes aRes = fetchTextWithUrl(it, audioPlaylistUrl, false);
                String aBase = (aRes.finalUrl != null && !aRes.finalUrl.isEmpty()) ? aRes.finalUrl : audioPlaylistUrl;
                ParsedPlaylist ap = parseMediaPlaylist(trimBom(aRes.text), aBase);
                if (!ap.segs.isEmpty()) audioPl = ap;
            } catch (Exception ignored) {}
        }

        final String vExt = videoPl.mapUri != null ? ".m4s" : ".ts";
        final String aExt = audioPl != null && audioPl.mapUri != null ? ".m4s" : ".ts";
        final List<SegmentJob> jobs = new ArrayList<>();
        for (int i = 0; i < videoPl.segs.size(); i++) {
            SegmentJob j = videoPl.segs.get(i);
            j.jobIdx = jobs.size();
            j.outFile = new File(segDir, segName(i, vExt));
            jobs.add(j);
        }
        if (audioPl != null) {
            File aSegDir = new File(new File(dir, "audio"), "segments");
            //noinspection ResultOfMethodCallIgnored
            aSegDir.mkdirs();
            for (int i = 0; i < audioPl.segs.size(); i++) {
                SegmentJob j = audioPl.segs.get(i);
                j.jobIdx = jobs.size();
                j.outFile = new File(aSegDir, segName(i, aExt));
                jobs.add(j);
            }
        }

        final int totalJobs = jobs.size();
        it.segments = totalJobs;
        it.duration = videoPl.duration;
        it.live = !videoPl.endList;
        final AtomicLong committedBytes = new AtomicLong(0L);
        if (it.doneSegs == null || it.doneSegs.length != totalJobs) {
            it.doneSegs = new boolean[totalJobs];
            it.segmentsDone = 0;
            it.received = 0;
        } else {
            int doneCount = 0;
            long prevBytes = 0L;
            for (int i = 0; i < totalJobs; i++) {
                if (it.doneSegs[i] && jobs.get(i).outFile.exists()) {
                    doneCount++;
                    prevBytes += jobs.get(i).outFile.length();
                } else {
                    it.doneSegs[i] = false;
                }
            }
            it.segmentsDone = doneCount;
            committedBytes.set(prevBytes);
            it.received = prevBytes;
        }
        persist(true);

        if (videoPl.mapUri != null) {
            File vInit = new File(dir, "init.mp4");
            if (!vInit.exists()) {
                byte[] init = fetchSegmentBytes(it, videoPl.mapUri, false, 20 * 1024 * 1024, -1, null, videoPl.mapRange, null, -1);
                writeFile(vInit, init);
                it.received = committedBytes.addAndGet(init.length);
            } else {
                it.received = committedBytes.addAndGet(vInit.length());
            }
        }
        if (audioPl != null && audioPl.mapUri != null) {
            File aInit = new File(new File(dir, "audio"), "init.mp4");
            if (!aInit.exists()) {
                byte[] init = fetchSegmentBytes(it, audioPl.mapUri, false, 20 * 1024 * 1024, -1, null, audioPl.mapRange, null, -1);
                writeFile(aInit, init);
                it.received = committedBytes.addAndGet(init.length);
            } else {
                it.received = committedBytes.addAndGet(aInit.length());
            }
        }

        final ConcurrentHashMap<String, byte[]> keyCache = new ConcurrentHashMap<>();
        for (SegmentJob j : jobs) {
            if (j.keyUri != null && !keyCache.containsKey(j.keyUri)) {
                keyCache.put(j.keyUri, fetchBytes(it, j.keyUri, false, 4096));
            }
        }

        final ConcurrentLinkedQueue<SegmentJob> pending = new ConcurrentLinkedQueue<>();
        for (SegmentJob j : jobs) if (!it.doneSegs[j.jobIdx]) pending.add(j);

        if (!pending.isEmpty()) {
            final int baseWorkers = clampInt(targetConcurrency(it, 1, 12), 1, totalJobs);
            final int maxCeiling = clampInt(configSlowMode ? 2 : Math.max(baseWorkers, 8), 1, totalJobs);
            it.maxWorkers = maxCeiling;
            final AtomicInteger curMax = new AtomicInteger(baseWorkers);
            final AtomicInteger consecOk = new AtomicInteger(0);
            final ConcurrentHashMap<Integer, Long> inFlightLive = new ConcurrentHashMap<>();
            final ConcurrentHashMap<Integer, Map<Integer, HttpURLConnection>> inFlight = new ConcurrentHashMap<>();
            final Set<Integer> commits = Collections.newSetFromMap(new ConcurrentHashMap<Integer, Boolean>());
            final AtomicBoolean failed = new AtomicBoolean(false);
            final Exception[] firstErr = new Exception[1];
            final AtomicInteger activeWorkers = new AtomicInteger(0);
            final ScheduledFuture<?> ticker = startProgressTicker(it, committedBytes, inFlightLive, 0L, totalJobs, gen);
            try {

            int poolSize = Math.min(maxCeiling, totalJobs);
            List<Future<?>> futures = new ArrayList<>();
            for (int w = 0; w < poolSize; w++) {
                final int wid = w;
                futures.add(workers.submit(new Runnable() {
                    @Override public void run() {
                        while (!failed.get() && !it.paused && !it.cancelled && it.gen == gen) {
                            SegmentJob job = pending.poll();
                            boolean isRace = false;
                            if (job == null) {
                                List<SegmentJob> stragglers = new ArrayList<>();
                                for (Map.Entry<Integer, Map<Integer, HttpURLConnection>> en : inFlight.entrySet()) {
                                    if (!commits.contains(en.getKey()) && en.getValue().size() < 2) {
                                        stragglers.add(jobs.get(en.getKey()));
                                    }
                                }
                                if (!stragglers.isEmpty() && stragglers.size() <= TAIL_RACE_THRESHOLD) {
                                    job = stragglers.get(wid % stragglers.size());
                                    isRace = true;
                                }
                            }
                            if (job == null) break;
                            final int jIdx = job.jobIdx;
                            if (it.doneSegs[jIdx] || commits.contains(jIdx)) continue;

                            if (wid >= curMax.get() && !isRace) {
                                pending.add(job);
                                if (!sleepInterruptible(250L, it, gen)) break;
                                continue;
                            }

                            Map<Integer, HttpURLConnection> raceMap = inFlight.get(jIdx);
                            if (raceMap == null) {
                                Map<Integer, HttpURLConnection> fresh = new ConcurrentHashMap<>();
                                raceMap = inFlight.putIfAbsent(jIdx, fresh);
                                if (raceMap == null) raceMap = fresh;
                            }
                            activeWorkers.incrementAndGet();
                            it.activeWorkers = activeWorkers.get();

                            boolean ok = false;
                            Exception lastEx = null;
                            for (int attempt = 0; attempt < 5; attempt++) {
                                if (failed.get() || it.paused || it.cancelled || it.gen != gen || commits.contains(jIdx)) {
                                    break;
                                }
                                boolean direct = preferDirect(job.url, it) || attempt != 1;
                                waitHostCooldown(job.url, it, gen);
                                try {
                                    inFlightLive.put(jIdx, 0L);
                                    byte[] buf = fetchSegmentBytes(it, job.url, direct, 64 * 1024 * 1024, wid, raceMap, job.byteRange, inFlightLive, jIdx);
                                    if (job.keyUri != null && keyCache.get(job.keyUri) != null) {
                                        buf = decrypt(buf, keyCache.get(job.keyUri), job.keyIv, job.seq);
                                    }
                                    if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
                                    if (commits.add(jIdx)) {
                                        writeFile(job.outFile, buf);
                                        synchronized (lock) {
                                            if (!it.doneSegs[jIdx]) {
                                                it.doneSegs[jIdx] = true;
                                                it.segmentsDone++;
                                                it.received = Math.max(it.received, committedBytes.addAndGet(buf.length));
                                            }
                                        }
                                        inFlightLive.remove(jIdx);
                                        for (Map.Entry<Integer, HttpURLConnection> rEn : raceMap.entrySet()) {
                                            if (rEn.getKey() != wid) {
                                                try { rEn.getValue().disconnect(); } catch (Exception ignored) {}
                                            }
                                        }
                                        if (consecOk.incrementAndGet() >= 8 && curMax.get() < maxCeiling) {
                                            curMax.incrementAndGet();
                                            consecOk.set(0);
                                        }
                                        persist(false);
                                    }
                                    ok = true;
                                    break;
                                } catch (Exception e) {
                                    lastEx = e;
                                    if (commits.contains(jIdx)) { ok = true; break; }
                                    if (e instanceof ThrottleException) {
                                        ThrottleException te = (ThrottleException) e;
                                        markThrottled(job.url, it, te.fromProxy, te.retryAfterMs);
                                        curMax.set(Math.max(1, curMax.get() / 2));
                                        consecOk.set(0);
                                        if (te.fromProxy) continue;
                                        if (te.code == 403 || te.code == 410 || attempt >= 2) maybeReResolve(it);
                                        if (!sleepInterruptible(throttleBackoffMs(attempt, te.retryAfterMs), it, gen)) break;
                                        continue;
                                    }
                                    if (!sleepInterruptible(throttleBackoffMs(attempt, 0L), it, gen)) break;
                                }
                            }

                            raceMap.remove(wid);
                            if (raceMap.isEmpty()) {
                                inFlight.remove(jIdx);
                                inFlightLive.remove(jIdx);
                            }
                            it.activeWorkers = Math.max(0, activeWorkers.decrementAndGet());

                            if (!ok && !commits.contains(jIdx) && !isRace
                                    && !it.paused && !it.cancelled && it.gen == gen) {
                                if (!failed.getAndSet(true)) firstErr[0] = lastEx;
                                break;
                            }
                        }
                    }
                }));
            }

            for (Future<?> f : futures) {
                try { f.get(); } catch (Exception ignored) {}
            }
            if (it.paused || it.cancelled || it.gen != gen) throw new IOException("paused");
            if (failed.get() && firstErr[0] != null) throw firstErr[0];
            } finally {
                if (ticker != null) ticker.cancel(false);
                it.activeWorkers = 0;
            }
        }

        // Write final local playlists (index.m3u8 + playlist.m3u8 alias)
        long exactBytes = 0;
        File initFile = new File(dir, "init.mp4");
        if (initFile.isFile()) exactBytes += initFile.length();
        for (SegmentJob j : jobs) {
            if (j.outFile.isFile()) exactBytes += j.outFile.length();
        }

        if (audioPl != null) {
            String aM3u8 = buildMediaM3u8(audioPl, "segments/", aExt, "init.mp4");
            writeFile(new File(new File(dir, "audio"), "index.m3u8"), aM3u8.getBytes(StandardCharsets.UTF_8));
            String vM3u8 = buildMediaM3u8(videoPl, "segments/", vExt, "init.mp4");
            writeFile(new File(dir, "video.m3u8"), vM3u8.getBytes(StandardCharsets.UTF_8));
            String master = "#EXTM3U\n#EXT-X-VERSION:6\n"
                    + "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Default\",DEFAULT=YES,AUTOSELECT=YES,URI=\"audio/index.m3u8\"\n"
                    + "#EXT-X-STREAM-INF:BANDWIDTH=4000000,AUDIO=\"aud\"\nvideo.m3u8\n";
            writeFile(new File(dir, "index.m3u8"), master.getBytes(StandardCharsets.UTF_8));
            writeFile(new File(dir, "playlist.m3u8"), master.getBytes(StandardCharsets.UTF_8));
        } else {
            String vM3u8 = buildMediaM3u8(videoPl, "segments/", vExt, "init.mp4");
            writeFile(new File(dir, "index.m3u8"), vM3u8.getBytes(StandardCharsets.UTF_8));
            writeFile(new File(dir, "playlist.m3u8"), vM3u8.getBytes(StandardCharsets.UTF_8));
        }

        synchronized (lock) {
            it.segmentsDone = totalJobs;
            it.received = Math.max(it.received, exactBytes);
            it.total = it.received;
        }
    }

    private String buildMediaM3u8(ParsedPlaylist pl, String segPrefix, String segExt, String initRel) {
        int count = pl.segs.size();
        StringBuilder out = new StringBuilder();
        out.append("#EXTM3U\n#EXT-X-VERSION:").append(pl.mapUri != null ? 6 : 3).append("\n#EXT-X-PLAYLIST-TYPE:VOD\n");
        out.append("#EXT-X-TARGETDURATION:").append(Math.max(2, (pl.duration + count - 1) / Math.max(1, count))).append('\n');
        if (pl.mapUri != null) out.append("#EXT-X-MAP:URI=\"").append(initRel).append("\"\n");
        for (int i = 0; i < count; i++) {
            out.append(pl.durs.size() > i ? pl.durs.get(i) : "#EXTINF:4,").append('\n');
            out.append(segPrefix).append(segName(i, segExt)).append('\n');
        }
        out.append("#EXT-X-ENDLIST\n");
        return out.toString();
    }

    private String segName(int idx, String ext) {
        return String.format(Locale.US, "seg%05d%s", idx, ext);
    }

    private byte[] decrypt(byte[] data, byte[] key, String ivHex, int seq) {
        try {
            byte[] iv = new byte[16];
            if (ivHex != null && !ivHex.isEmpty()) {
                String h = ivHex.startsWith("0x") || ivHex.startsWith("0X") ? ivHex.substring(2) : ivHex;
                while (h.length() < 32) h = "0" + h;
                for (int i = 0; i < 16; i++) iv[i] = (byte) Integer.parseInt(h.substring(i * 2, i * 2 + 2), 16);
            } else {
                iv[12] = (byte) (seq >>> 24);
                iv[13] = (byte) (seq >>> 16);
                iv[14] = (byte) (seq >>> 8);
                iv[15] = (byte) seq;
            }
            Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
            return c.doFinal(data);
        } catch (Exception e) {
            return data;
        }
    }

    private String fetchText(Item it, String url, boolean direct) throws IOException {
        return fetchTextWithUrl(it, url, direct).text;
    }

    private FetchTextRes fetchTextWithUrl(Item it, String url, boolean direct) throws IOException {
        IOException last = null;
        String curUrl = url;
        for (int attempt = 0; attempt < 4; attempt++) {
            boolean useDirect = direct || preferDirect(curUrl, it) || attempt != 1;
            waitHostCooldown(curUrl, it, it != null ? it.gen : -1);
            HttpURLConnection c = openWithHeaders(curUrl, it != null ? it.ref : "", null, useDirect, it != null ? it.headers : null);
            if (it != null) it.conns.add(c);
            try {
                int code = c.getResponseCode();
                if (code == 429 || code == 503 || code == 403 || code == 410) {
                    long ra = parseRetryAfterMs(c);
                    markThrottled(curUrl, it, !useDirect, ra);
                    last = new ThrottleException(code, ra, !useDirect);
                    if ((code == 403 || code == 410) && it != null && !it.reResolvedOnce) {
                        String prev = it.url;
                        if (maybeReResolve(it) && it.url != null && curUrl.equals(prev)) curUrl = it.url;
                    }
                    if (!useDirect) continue;
                    sleepInterruptible(throttleBackoffMs(attempt, ra), it, it != null ? it.gen : -1);
                    continue;
                }
                if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
                String finalUrl = c.getURL() != null ? c.getURL().toString() : curUrl;
                try (InputStream raw = c.getInputStream();
                     InputStream in = wrapEncoding(c, raw)) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int n, total = 0;
                    int max = 8 * 1024 * 1024;
                    while ((n = in.read(buf)) >= 0) {
                        if (it != null && (it.paused || it.cancelled)) throw new IOException("paused");
                        total += n;
                        if (total > max) throw new IOException("response too large");
                        out.write(buf, 0, n);
                    }
                    return new FetchTextRes(new String(out.toByteArray(), StandardCharsets.UTF_8), finalUrl);
                }
            } catch (IOException ioe) {
                last = ioe;
                if (it != null && (it.paused || it.cancelled)) throw ioe;
            } finally {
                if (it != null) it.conns.remove(c);
                try { c.disconnect(); } catch (Exception ignored) {}
            }
        }
        throw last != null ? last : new IOException("playlist fetch failed");
    }

    private byte[] fetchBytes(Item it, String url, boolean direct, int max) throws IOException {
        return fetchSegmentBytes(it, url, direct, max, -1, null, null, null, -1);
    }

    private byte[] fetchSegmentBytes(Item it, String url, boolean direct, int max,
                                     int wid, Map<Integer, HttpURLConnection> raceMap,
                                     String byteRange, ConcurrentHashMap<Integer, Long> liveMap, int liveKey) throws IOException {
        HttpURLConnection c = openWithHeaders(url, it.ref, byteRange, direct, it.headers);
        it.conns.add(c);
        if (raceMap != null && wid >= 0) raceMap.put(wid, c);
        try {
            int code = c.getResponseCode();
            if (code == 429 || code == 503 || code == 403 || code == 410) {
                throw new ThrottleException(code, parseRetryAfterMs(c), !direct);
            }
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            try (InputStream raw = c.getInputStream();
                 InputStream in = wrapEncoding(c, raw)) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[65536];
                int n, total = 0;
                while ((n = in.read(buf)) >= 0) {
                    if (it.paused || it.cancelled) throw new IOException("paused");
                    total += n;
                    if (total > max) throw new IOException("response too large");
                    out.write(buf, 0, n);
                    if (liveMap != null && liveKey >= 0) {
                        Long cur = liveMap.get(liveKey);
                        if (cur == null || total > cur) liveMap.put(liveKey, (long) total);
                    }
                }
                return out.toByteArray();
            }
        } finally {
            if (raceMap != null && wid >= 0) raceMap.remove(wid);
            it.conns.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static InputStream wrapEncoding(HttpURLConnection c, InputStream raw) throws IOException {
        String enc = c.getContentEncoding();
        if (enc == null) return raw;
        String low = enc.toLowerCase(Locale.US);
        if (low.contains("gzip")) return new GZIPInputStream(raw);
        if (low.contains("deflate")) return new InflaterInputStream(raw);
        return raw;
    }

    private static byte[] readStreamPrefix(HttpURLConnection c, InputStream raw, int limit) throws IOException {
        InputStream in = wrapEncoding(c, raw);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[limit];
        int total = 0;
        while (total < limit) {
            int n = in.read(buf, 0, limit - total);
            if (n < 0) break;
            out.write(buf, 0, n);
            total += n;
        }
        return out.toByteArray();
    }

    // ---------------------------------------------------------------- serving

    public boolean serve(OutputStream out, String pathname, String range) throws IOException {
        if (pathname == null || !pathname.startsWith("/offline/")) return false;
        String rest = pathname.substring("/offline/".length());
        int slash = rest.indexOf('/');
        if (slash <= 0) return false;
        String id = rest.substring(0, slash);
        String rel = rest.substring(slash + 1);
        if (rel.contains("..")) return false;
        Item it = find(id);
        if (it == null) return false;
        File dir = new File(root, id);
        File file;
        if (rel.matches("(?i)^poster\\.(?:jpg|jpeg|png|webp)$")) {
            file = new File(dir, rel);
        } else if ("hls".equals(it.kind)) {
            if ("index.m3u8".equals(rel) || "playlist.m3u8".equals(rel)) {
                File idx = new File(dir, "index.m3u8");
                file = idx.isFile() ? idx : new File(dir, "playlist.m3u8");
            } else if ("video.m3u8".equals(rel) || "init.mp4".equals(rel)
                    || "audio/index.m3u8".equals(rel) || "audio/init.mp4".equals(rel)) {
                file = new File(dir, rel);
            } else if (rel.matches("(?:audio/)?segments/seg\\d{5}\\.(?:ts|m4s)")) {
                file = new File(dir, rel);
            } else {
                return false;
            }
        } else if ("reading".equals(it.kind)) {
            if ("manifest.json".equals(rel) || rel.matches("(?i)^p\\d{4}\\.(?:jpg|jpeg|png|webp|gif|avif)$")) {
                file = new File(dir, rel);
            } else {
                return false;
            }
        } else if ("book".equals(it.kind)) {
            if ("chapters.json".equals(rel) || rel.equals("media" + extFor(it))) {
                file = new File(dir, rel);
            } else {
                return false;
            }
        } else {
            if (!rel.equals("media" + extFor(it))) return false;
            file = new File(dir, rel);
        }
        if (!file.isFile()) return false;
        long total = file.length();
        long start = 0, end = total - 1;
        boolean ranged = false;
        if (range != null && range.startsWith("bytes=")) {
            try {
                String spec = range.substring(6).split(",")[0].trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (a.isEmpty()) {
                        long suffix = Long.parseLong(b);
                        start = Math.max(0, total - suffix);
                    } else {
                        start = Long.parseLong(a);
                        if (!b.isEmpty()) end = Long.parseLong(b);
                    }
                    ranged = true;
                }
            } catch (Exception ignored) {}
        }
        if (start < 0) start = 0;
        if (start >= total) {
            writeHead(out, 416, mimeFor(file), 0, "Content-Range: bytes */" + total + "\r\n");
            return true;
        }
        if (end >= total) end = total - 1;
        if (end < start) end = start;
        long len = end - start + 1;
        String extra = "Accept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n";
        if (ranged) extra = "Content-Range: bytes " + start + "-" + end + "/" + total + "\r\n" + extra;
        writeHead(out, ranged ? 206 : 200, mimeFor(file), len, extra);
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            raf.seek(start);
            byte[] buf = new byte[65536];
            long left = len;
            while (left > 0) {
                int n = raf.read(buf, 0, (int) Math.min(buf.length, left));
                if (n < 0) break;
                out.write(buf, 0, n);
                left -= n;
            }
            out.flush();
        }
        return true;
    }

    private void writeHead(OutputStream out, int code, String type, long len, String extra) throws IOException {
        String reason = code == 206 ? "Partial Content" : (code == 416 ? "Range Not Satisfiable" : "OK");
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
        h.append("Content-Type: ").append(type).append("\r\n");
        h.append("Content-Length: ").append(len).append("\r\n");
        h.append(extra == null ? "" : extra);
        h.append("Connection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private String mimeFor(File f) {
        String n = f.getName().toLowerCase(Locale.US);
        if (n.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
        if (n.endsWith(".ts")) return "video/mp2t";
        if (n.endsWith(".m4s")) return "video/iso.segment";
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".webm")) return "video/webm";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".m4a")) return "audio/mp4";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".gif")) return "image/gif";
        if (n.endsWith(".avif")) return "image/avif";
        if (n.endsWith(".pdf")) return "application/pdf";
        if (n.endsWith(".epub")) return "application/epub+zip";
        if (n.endsWith(".html") || n.endsWith(".htm")) return "text/html; charset=utf-8";
        if (n.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }

    // ---------------------------------------------------------------- helpers

    public static String guessKind(String url, String type) {
        return guessKind(url, type, "");
    }

    public static String guessKind(String url, String type, String headText) {
        String h = trimBom(headText == null ? "" : headText).trim();
        if (h.startsWith("#EXTM3U") || h.toUpperCase(Locale.US).startsWith("#EXTM3U")) return "hls";
        if (h.startsWith("<MPD") || (h.startsWith("<?xml") && h.contains("<MPD"))) return "dash";
        String u = (url == null ? "" : url).toLowerCase(Locale.US).split("[?#]")[0];
        String t = (type == null ? "" : type).toLowerCase(Locale.US);
        if (t.contains("mpegurl") || u.endsWith(".m3u8")) return "hls";
        if (t.contains("dash+xml") || u.endsWith(".mpd")) return "dash";
        if (t.startsWith("video/") || u.matches(".*\\.(mp4|m4v|webm|mov|mkv)$")) return "mp4";
        if (t.startsWith("audio/") || u.matches(".*\\.(mp3|m4a|aac|flac|opus|ogg)$")) return "audio";
        return "file";
    }

    private static String trimBom(String s) {
        if (s != null && !s.isEmpty() && s.charAt(0) == '\uFEFF') return s.substring(1);
        return s == null ? "" : s;
    }

    private static int clampInt(int v, int a, int b) {
        return Math.max(a, Math.min(b, v));
    }

    private static String extFor(Item it) {
        if ("book".equals(it.kind)) {
            return "epub".equalsIgnoreCase(it.format) ? ".epub" : ".pdf";
        }
        String ct = it.type == null ? "" : it.type.toLowerCase(Locale.US);
        if (ct.contains("webm")) return ".webm";
        if (ct.contains("matroska") || ct.contains("mkv")) return ".mkv";
        if (ct.contains("quicktime")) return ".mov";
        if (ct.contains("epub")) return ".epub";
        if (ct.contains("pdf")) return ".pdf";
        if ("torrent".equals(it.kind) && it.format != null && !it.format.isEmpty()) {
            String f = it.format.toLowerCase(Locale.US);
            if (!f.startsWith(".")) f = "." + f;
            if (f.matches("\\.(mp4|m4v|mkv|webm|mov|avi|ts)$")) return f;
        }
        String m = String.valueOf(it.url).replaceAll("(?i).*\\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|opus|ogg|pdf|epub)(?:[?#].*)?$", "$1");
        if (m.length() <= 5 && !m.equals(it.url)) return "." + m.toLowerCase(Locale.US);
        return "audio".equals(it.kind) ? ".m4a" : ".mp4";
    }

    private static String safeName(String s) {
        String v = String.valueOf(s == null ? "SuperBox download" : s)
                .replaceAll("[\\\\/:*?\"<>|]+", " ").replaceAll("\\s+", " ").trim();
        if (v.isEmpty()) v = "SuperBox download";
        return v.length() > 120 ? v.substring(0, 120) : v;
    }

    private static String human(long n) {
        if (n < 1024) return n + " B";
        if (n < 1024L * 1024) return String.format(Locale.US, "%.1f KB", n / 1024.0);
        if (n < 1024L * 1024 * 1024) return String.format(Locale.US, "%.1f MB", n / 1048576.0);
        return String.format(Locale.US, "%.2f GB", n / 1073741824.0);
    }

    private static long parseLong(String s, long d) {
        try { return Long.parseLong(String.valueOf(s).trim()); } catch (Exception e) { return d; }
    }

    private static String attr(String line, String key) {
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile(key + "=(\"([^\"]*)\"|[^,]*)").matcher(line);
        if (!m.find()) return "";
        return m.group(2) != null ? m.group(2) : m.group(1);
    }

    private static String resolve(String base, String rel) {
        try { return new URL(new URL(base), rel).toString(); } catch (Exception e) { return rel; }
    }

    private static String readFile(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) >= 0) out.write(b, 0, n);
            return out.toString("UTF-8");
        }
    }

    private static void writeFile(File f, byte[] data) throws IOException {
        File p = f.getParentFile();
        if (p != null) //noinspection ResultOfMethodCallIgnored
            p.mkdirs();
        try (FileOutputStream fo = new FileOutputStream(f)) {
            fo.write(data);
            fo.getFD().sync();
        }
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
