package com.superbox.mobile;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Offline engine shared by the phone and TV builds.
 *
 * <p>MP4/direct files are split into fixed byte ranges and fetched over
 * several sockets; the last range is raced across the Shield tunnel and the
 * direct host connection first (non-faststart files keep their index there).
 * HLS playlists are expanded into segments, AES-128 keys are fetched once and
 * every segment is decrypted on write, so the saved copy needs no network and
 * no key. Completed ranges and segments are persisted in meta.json, which is
 * what makes pause/resume survive a process restart.</p>
 *
 * <p>LocalServer exposes this over /api/dl and serves the saved files from
 * /offline/&lt;id&gt;/... with real byte-range responses.</p>
 */
public class DownloadManager {
    private static final String TAG = "SuperBoxDl";
    private static final int CHUNK = 4 * 1024 * 1024;
    private static final int PARALLEL = 5;
    private static final int SEG_PARALLEL = 4;
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    public interface Net {
        HttpURLConnection open(String url, String referer, String range, boolean direct) throws IOException;
    }

    public static class Item {
        public String id = "";
        public String title = "";
        public String url = "";
        public String kind = "mp4";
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
        public String ref = "";
        public String page = "";
        public int duration = 0;
        public boolean live = false;
        public long speed = 0;
        transient long lastSampleAt = 0;
        transient long lastSampleBytes = 0;
        transient volatile boolean paused = false;
        transient volatile boolean cancelled = false;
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

    private final Context context;
    private final Net net;
    private final File root;
    private final File indexFile;
    private final Map<String, Item> items = new HashMap<>();
    private final List<JSONObject> sniffed = new ArrayList<>();
    private final ExecutorService workers = Executors.newFixedThreadPool(PARALLEL + 2);
    private final Object lock = new Object();

    public DownloadManager(Context context, Net net) {
        this.context = context.getApplicationContext();
        this.net = net;
        this.root = new File(this.context.getFilesDir(), "downloads");
        this.indexFile = new File(root, "index.json");
        //noinspection ResultOfMethodCallIgnored
        root.mkdirs();
        load();
    }

    // ---------------------------------------------------------------- index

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
                    if ("downloading".equals(it.status) || "queued".equals(it.status)) {
                        it.status = it.received > 0 ? "paused" : "error";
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
        it.status = o.optString("status", "paused");
        it.total = o.optLong("total", 0);
        it.received = o.optLong("received", 0);
        it.createdAt = o.optLong("createdAt", 0);
        it.updatedAt = o.optLong("updatedAt", 0);
        it.error = o.optString("error", "");
        it.segments = o.optInt("segments", 0);
        it.segmentsDone = o.optInt("segmentsDone", 0);
        it.ref = o.optString("ref", "");
        it.page = o.optString("page", "");
        it.duration = o.optInt("duration", 0);
        it.live = o.optBoolean("live", false);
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
            o.put("id", it.id);
            o.put("title", it.title);
            o.put("url", it.url);
            o.put("kind", it.kind);
            o.put("status", it.status);
            o.put("total", it.total);
            o.put("received", it.received);
            o.put("createdAt", it.createdAt);
            o.put("updatedAt", it.updatedAt);
            o.put("error", it.error);
            o.put("segments", it.segments);
            o.put("segmentsDone", it.segmentsDone);
            o.put("ref", it.ref);
            o.put("page", it.page);
            o.put("duration", it.duration);
            o.put("live", it.live);
            o.put("percent", it.total > 0 ? Math.min(100, Math.round(it.received * 1000.0 / it.total) / 10.0)
                    : ("done".equals(it.status) ? 100 : 0));
            o.put("speed", it.speed);
            o.put("totalHuman", human(it.total));
            o.put("receivedHuman", human(it.received));
            o.put("playUrl", "done".equals(it.status)
                    ? "/offline/" + it.id + "/" + ("hls".equals(it.kind) ? "playlist.m3u8" : "media" + extFor(it))
                    : "");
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

    private void persist() {
        synchronized (lock) {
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
                j.put("version", 1);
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
                        it.speed = Math.max(0, (it.received - it.lastSampleBytes) * 1000L / (now - it.lastSampleAt));
                    }
                    it.lastSampleAt = now;
                    it.lastSampleBytes = it.received;
                } else it.speed = 0;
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

    public void sniff(String url, String title, String kind) {
        if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) return;
        if (url.contains("127.0.0.1") || url.contains("localhost")) return;
        String k = kind == null || kind.isEmpty() ? guessKind(url, "") : kind;
        if ("file".equals(k)) return;
        synchronized (lock) {
            for (JSONObject o : sniffed) {
                if (url.equals(o.optString("url"))) {
                    try {
                        if (title != null && !title.isEmpty()) o.put("title", title);
                        o.put("lastSeen", System.currentTimeMillis());
                    } catch (Exception ignored) {}
                    return;
                }
            }
            try {
                JSONObject o = new JSONObject();
                o.put("id", UUID.randomUUID().toString().replace("-", "").substring(0, 16));
                o.put("url", url);
                o.put("title", title == null || title.isEmpty() ? "Detected stream" : title);
                o.put("kind", k);
                o.put("type", "");
                o.put("size", 0);
                o.put("ts", System.currentTimeMillis());
                o.put("lastSeen", System.currentTimeMillis());
                sniffed.add(0, o);
                while (sniffed.size() > 60) sniffed.remove(sniffed.size() - 1);
            } catch (Exception ignored) {}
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

    // ---------------------------------------------------------------- start

    public JSONObject start(JSONObject p) throws Exception {
        String url = p.optString("url", "").trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw new IllegalArgumentException("A http(s) stream URL is required");
        }
        String kind = p.optString("kind", "");
        if (kind.isEmpty()) kind = guessKind(url, "");
        if ("dash".equals(kind)) throw new IllegalArgumentException("DASH downloads are not supported yet");
        synchronized (lock) {
            for (Item it : items.values()) {
                if (it.url.equals(url) && !"error".equals(it.status) && !"done".equals(it.status)) {
                    return toJson(it);
                }
            }
            Item it = new Item();
            it.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            it.title = safeName(p.optString("title", "SuperBox download"));
            it.url = url;
            it.kind = "hls".equals(kind) ? "hls" : ("audio".equals(kind) ? "audio" : "mp4");
            it.total = p.optLong("size", 0);
            it.ref = p.optString("ref", "");
            it.page = p.optString("page", "");
            it.createdAt = System.currentTimeMillis();
            it.updatedAt = it.createdAt;
            items.put(it.id, it);
            persist();
            final Item task = it;
            workers.submit(new Runnable() {
                @Override public void run() { DownloadManager.this.run(task); }
            });
            return toJson(it);
        }
    }

    public JSONObject pause(String id) {
        Item it = find(id);
        if (it == null) return null;
        it.paused = true;
        it.abortAll();
        synchronized (lock) {
            if ("downloading".equals(it.status) || "queued".equals(it.status)) it.status = "paused";
            it.speed = 0;
            it.updatedAt = System.currentTimeMillis();
            persist();
            return toJson(it);
        }
    }

    public JSONObject resume(String id) {
        Item it = find(id);
        if (it == null) return null;
        if ("done".equals(it.status) || "downloading".equals(it.status)) return toJson(it);
        it.paused = false;
        it.cancelled = false;
        it.error = "";
        it.status = "queued";
        synchronized (lock) { persist(); }
        workers.submit(new Runnable() {
            @Override public void run() { DownloadManager.this.run(it); }
        });
        return toJson(it);
    }

    public JSONObject cancel(String id) {
        Item it = find(id);
        if (it == null) return null;
        it.paused = true;
        it.cancelled = true;
        it.abortAll();
        synchronized (lock) {
            it.status = "cancelled";
            it.speed = 0;
            it.updatedAt = System.currentTimeMillis();
            persist();
            return toJson(it);
        }
    }

    public boolean delete(String id) {
        Item it = find(id);
        if (it == null) return false;
        it.paused = true;
        it.cancelled = true;
        it.abortAll();
        synchronized (lock) {
            items.remove(it.id);
            deleteTree(new File(root, it.id));
            persist();
        }
        return true;
    }

    private Item find(String id) {
        synchronized (lock) { return items.get(String.valueOf(id)); }
    }

    // ---------------------------------------------------------------- run

    private void run(Item it) {
        try {
            setStatus(it, "downloading");
            if ("hls".equals(it.kind)) downloadHls(it);
            else downloadDirect(it);
            if (it.cancelled) return;
            synchronized (lock) {
                it.status = "done";
                it.speed = 0;
                it.updatedAt = System.currentTimeMillis();
                it.received = it.total > 0 ? it.total : it.received;
                persist();
            }
        } catch (Exception e) {
            if (it.paused || it.cancelled) {
                setStatus(it, it.cancelled ? "cancelled" : "paused");
                return;
            }
            synchronized (lock) {
                it.status = "error";
                it.error = String.valueOf(e.getMessage()).substring(0, Math.min(280, String.valueOf(e.getMessage()).length()));
                it.speed = 0;
                it.updatedAt = System.currentTimeMillis();
                persist();
            }
            Log.w(TAG, "download " + it.id + " failed: " + e.getMessage());
        }
    }

    private void setStatus(Item it, String status) {
        synchronized (lock) {
            it.status = status;
            it.updatedAt = System.currentTimeMillis();
            persist();
        }
    }

    private void downloadDirect(Item it) throws Exception {
        File dir = new File(root, it.id);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        File out = new File(dir, "media" + extFor(it));
        if (it.total <= 0) probe(it);
        if (it.total <= 0) throw new IOException("The server did not report a file size");
        int count = (int) ((it.total + CHUNK - 1) / CHUNK);
        if (it.chunks == null || it.chunks.length != count) {
            it.chunks = new boolean[count];
            it.received = 0;
        }
        try (RandomAccessFile raf = new RandomAccessFile(out, "rw")) {
            if (it.chunks.length == 0) throw new IOException("empty file");
            // Tail first, raced across both exits.
            int tail = count - 1;
            if (!it.chunks[tail]) {
                byte[] buf = raceChunk(it, tail);
                raf.seek((long) tail * CHUNK);
                raf.write(buf);
                it.chunks[tail] = true;
                it.received += buf.length;
                persist();
            }
            AtomicInteger cursor = new AtomicInteger(0);
            AtomicInteger active = new AtomicInteger(0);
            AtomicBoolean failed = new AtomicBoolean(false);
            final Exception[] failure = new Exception[1];
            Object done = new Object();
            final Runnable[] nextRef = new Runnable[1];
            Runnable next = new Runnable() {
                @Override public void run() {
                    if (failed.get() || it.paused) {
                        synchronized (done) { done.notifyAll(); }
                        return;
                    }
                    while (active.get() < PARALLEL && cursor.get() < count) {
                        final int idx = cursor.getAndIncrement();
                        if (it.chunks[idx]) continue;
                        active.incrementAndGet();
                        workers.submit(new Runnable() {
                            @Override public void run() {
                                try {
                                    byte[] buf = fetchChunk(it, idx, idx % 2 == 0);
                                    if (it.paused) throw new IOException("paused");
                                    synchronized (raf) {
                                        raf.seek((long) idx * CHUNK);
                                        raf.write(buf);
                                    }
                                    it.chunks[idx] = true;
                                    it.received += buf.length;
                                    persist();
                                } catch (Exception e) {
                                    if (!it.paused && !failed.getAndSet(true)) failure[0] = e;
                                } finally {
                                    active.decrementAndGet();
                                    synchronized (done) { done.notifyAll(); }
                                    nextRef[0].run();
                                }
                            }
                        });
                    }
                    if (cursor.get() >= count && active.get() == 0) {
                        synchronized (done) { done.notifyAll(); }
                    }
                }
            };
            nextRef[0] = next;
            synchronized (done) {
                next.run();
                while (active.get() > 0 || cursor.get() < count) {
                    if (failed.get() || it.paused) break;
                    done.wait(500);
                }
            }
            if (it.paused) throw new IOException("paused");
            if (failed.get() && failure[0] != null) throw failure[0];
        }
    }

    private void probe(Item it) throws IOException {
        for (int lane = 0; lane < 2; lane++) {
            HttpURLConnection c = null;
            try {
                c = net.open(it.url, it.ref, "bytes=0-1", lane == 1);
                c.setRequestProperty("Accept", "*/*");
                int code = c.getResponseCode();
                String cr = c.getHeaderField("Content-Range");
                if (cr != null) {
                    int slash = cr.lastIndexOf('/');
                    if (slash >= 0) it.total = parseLong(cr.substring(slash + 1), 0);
                }
                if (it.total <= 0) {
                    long cl = parseLong(c.getHeaderField("Content-Length"), 0);
                    if (cl > 2) it.total = cl;
                }
                if (code >= 200 && code < 400 && it.total > 0) return;
            } catch (Exception ignored) {
            } finally {
                if (c != null) try { c.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private byte[] raceChunk(Item it, int index) throws Exception {
        final byte[][] got = new byte[1][];
        final Exception[] err = new Exception[1];
        Thread a = new Thread(new Runnable() {
            @Override public void run() {
                try { got[0] = fetchChunk(it, index, false); } catch (Exception e) { err[0] = e; }
            }
        });
        Thread b = new Thread(new Runnable() {
            @Override public void run() {
                try {
                    byte[] v = fetchChunk(it, index, true);
                    synchronized (got) { if (got[0] == null) got[0] = v; }
                } catch (Exception ignored) {}
            }
        });
        a.start(); b.start();
        a.join(60000); b.join(60000);
        if (got[0] == null) throw err[0] != null ? err[0] : new IOException("tail chunk failed");
        return got[0];
    }

    private byte[] fetchChunk(Item it, int index, boolean direct) throws Exception {
        long start = (long) index * CHUNK;
        long end = Math.min(it.total - 1, start + CHUNK - 1);
        int want = (int) (end - start + 1);
        HttpURLConnection c = net.open(it.url, it.ref, "bytes=" + start + "-" + end, direct);
        it.conns.add(c);
        try {
            int code = c.getResponseCode();
            if (code != 200 && code != 206) throw new IOException("HTTP " + code);
            try (InputStream in = new BufferedInputStream(c.getInputStream(), 65536)) {
                byte[] buf = new byte[want];
                int off = 0;
                while (off < want) {
                    int n = in.read(buf, off, want - off);
                    if (n < 0) break;
                    off += n;
                }
                if (off < want) throw new IOException("short range " + off + "/" + want);
                return buf;
            }
        } finally {
            it.conns.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    // ---------------------------------------------------------------- hls

    private void downloadHls(Item it) throws Exception {
        File dir = new File(root, it.id);
        File segDir = new File(dir, "segments");
        //noinspection ResultOfMethodCallIgnored
        segDir.mkdirs();
        String playlistUrl = it.url;
        String body = fetchText(it, playlistUrl, false);
        if (!body.contains("#EXTM3U")) throw new IOException("Not an HLS playlist");

        if (body.contains("#EXT-X-STREAM-INF")) {
            String best = null;
            long bestBw = -1;
            String[] lines = body.split("\\r?\\n");
            for (int i = 0; i < lines.length; i++) {
                if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
                long bw = parseLong(attr(lines[i], "BANDWIDTH"), 0);
                int j = i + 1;
                while (j < lines.length && (lines[j].trim().isEmpty() || lines[j].startsWith("#"))) j++;
                if (j >= lines.length) continue;
                if (bw > bestBw) { bestBw = bw; best = resolve(playlistUrl, lines[j].trim()); }
            }
            if (best != null) {
                playlistUrl = best;
                body = fetchText(it, playlistUrl, false);
            }
        }

        List<String> segUrls = new ArrayList<>();
        List<String> durs = new ArrayList<>();
        List<String[]> keys = new ArrayList<>();
        String keyUri = null, keyIv = null;
        String mapUri = null;
        int seq = 0;
        int duration = 0;
        boolean endList = false;
        String[] lines = body.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-KEY")) {
                String method = attr(line, "METHOD");
                keyUri = "NONE".equalsIgnoreCase(method) ? null : resolve(playlistUrl, attr(line, "URI"));
                keyIv = attr(line, "IV");
                continue;
            }
            if (line.startsWith("#EXT-X-MAP")) {
                mapUri = resolve(playlistUrl, attr(line, "URI"));
                continue;
            }
            if (line.startsWith("#EXTINF")) {
                try {
                    int c = line.indexOf(':');
                    int comma = line.indexOf(',', c);
                    double d = Double.parseDouble(line.substring(c + 1, comma > 0 ? comma : line.length()));
                    duration += (int) Math.round(d);
                    durs.add(line);
                } catch (Exception ignored) { durs.add("#EXTINF:4,"); }
                continue;
            }
            if (line.startsWith("#EXT-X-ENDLIST")) { endList = true; continue; }
            if (line.startsWith("#")) continue;
            segUrls.add(resolve(playlistUrl, line));
            keys.add(keyUri == null ? null : new String[]{keyUri, keyIv});
            seq++;
        }
        if (segUrls.isEmpty()) throw new IOException("The playlist has no segments");
        it.segments = segUrls.size();
        it.duration = duration;
        it.live = !endList;
        if (it.doneSegs == null || it.doneSegs.length != segUrls.size()) {
            it.doneSegs = new boolean[segUrls.size()];
            it.segmentsDone = 0;
            it.received = 0;
        }
        persist();

        boolean fmp4 = mapUri != null;
        String segExt = fmp4 ? ".m4s" : ".ts";
        if (mapUri != null && !new File(dir, "init.mp4").exists()) {
            byte[] init = fetchBytes(it, mapUri, false, 20 * 1024 * 1024);
            writeFile(new File(dir, "init.mp4"), init);
            it.received += init.length;
        }

        final Map<String, byte[]> keyCache = new HashMap<>();
        for (String[] k : keys) {
            if (k == null || keyCache.containsKey(k[0])) continue;
            keyCache.put(k[0], fetchBytes(it, k[0], false, 4096));
        }

        AtomicInteger cursor = new AtomicInteger(0);
        AtomicInteger active = new AtomicInteger(0);
        AtomicBoolean failed = new AtomicBoolean(false);
        final Exception[] failure = new Exception[1];
        Object done = new Object();
        final String fPlaylist = playlistUrl;
        final String fExt = segExt;
        final Runnable[] nextRef = new Runnable[1];
        Runnable next = new Runnable() {
            @Override public void run() {
                if (failed.get() || it.paused) {
                    synchronized (done) { done.notifyAll(); }
                    return;
                }
                while (active.get() < SEG_PARALLEL && cursor.get() < segUrls.size()) {
                    final int idx = cursor.getAndIncrement();
                    if (it.doneSegs[idx]) continue;
                    active.incrementAndGet();
                    workers.submit(new Runnable() {
                        @Override public void run() {
                            try {
                                String[] k = keys.get(idx);
                                byte[] buf = fetchBytes(it, segUrls.get(idx), idx % 2 == 0, 64 * 1024 * 1024);
                                if (k != null && keyCache.get(k[0]) != null) {
                                    buf = decrypt(buf, keyCache.get(k[0]), k[1], idx);
                                }
                                writeFile(new File(segDir, segName(idx, fExt)), buf);
                                it.doneSegs[idx] = true;
                                it.received += buf.length;
                                synchronized (lock) { it.segmentsDone++; }
                                persist();
                            } catch (Exception e) {
                                if (!it.paused && !failed.getAndSet(true)) failure[0] = e;
                            } finally {
                                active.decrementAndGet();
                                synchronized (done) { done.notifyAll(); }
                                nextRef[0].run();
                            }
                        }
                    });
                }
                if (cursor.get() >= segUrls.size() && active.get() == 0) {
                    synchronized (done) { done.notifyAll(); }
                }
            }
        };
        nextRef[0] = next;
        synchronized (done) {
            next.run();
            while (active.get() > 0 || cursor.get() < segUrls.size()) {
                if (failed.get() || it.paused) break;
                done.wait(500);
            }
        }
        if (it.paused) throw new IOException("paused");
        if (failed.get() && failure[0] != null) throw failure[0];

        StringBuilder out = new StringBuilder();
        out.append("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n");
        out.append("#EXT-X-TARGETDURATION:").append(Math.max(2, (duration + segUrls.size() - 1) / Math.max(1, segUrls.size()))).append('\n');
        if (fmp4) out.append("#EXT-X-MAP:URI=\"init.mp4\"\n");
        for (int i = 0; i < segUrls.size(); i++) {
            out.append(durs.size() > i ? durs.get(i) : "#EXTINF:4,").append('\n');
            out.append("segments/").append(segName(i, segExt)).append('\n');
        }
        out.append("#EXT-X-ENDLIST\n");
        writeFile(new File(dir, "playlist.m3u8"), out.toString().getBytes(StandardCharsets.UTF_8));
        synchronized (lock) {
            it.segmentsDone = segUrls.size();
            it.received = it.total > 0 ? it.received : it.received;
        }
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
        byte[] b = fetchBytes(it, url, direct, 8 * 1024 * 1024);
        return new String(b, StandardCharsets.UTF_8);
    }

    private byte[] fetchBytes(Item it, String url, boolean direct, int max) throws IOException {
        HttpURLConnection c = net.open(url, it.ref, null, direct);
        it.conns.add(c);
        try {
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            try (InputStream in = c.getInputStream()) {
                java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[65536];
                int n, total = 0;
                while ((n = in.read(buf)) >= 0) {
                    total += n;
                    if (total > max) throw new IOException("response too large");
                    out.write(buf, 0, n);
                    if (it.paused) throw new IOException("paused");
                }
                return out.toByteArray();
            }
        } finally {
            it.conns.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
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
        File file;
        if ("hls".equals(it.kind)) {
            if ("playlist.m3u8".equals(rel)) file = new File(new File(root, id), "playlist.m3u8");
            else if ("init.mp4".equals(rel)) file = new File(new File(root, id), "init.mp4");
            else if (rel.matches("segments/seg\\d{5}\\.(ts|m4s)")) file = new File(new File(root, id), rel);
            else return false;
        } else {
            if (!rel.equals("media" + extFor(it))) return false;
            file = new File(new File(root, id), rel);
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
            writeHead(out, 416, mimeFor(file), 0,
                    "Content-Range: bytes */" + total + "\r\n");
            return true;
        }
        if (end >= total) end = total - 1;
        if (end < start) end = start;
        long len = end - start + 1;
        String extra = "Accept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n";
        if (ranged) extra = "Content-Range: bytes " + start + "-" + end + "/" + total + "\r\n" + extra;
        writeHead(out, ranged ? 206 : 200, mimeFor(file), len, extra);
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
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
        if (len > 0) h.append("Content-Length: ").append(len).append("\r\n");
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
        if (n.endsWith(".mp4")) return "video/mp4";
        if (n.endsWith(".m4a")) return "audio/mp4";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        return "application/octet-stream";
    }

    // ---------------------------------------------------------------- helpers

    public static String guessKind(String url, String type) {
        String u = url == null ? "" : url;
        String t = type == null ? "" : type.toLowerCase(Locale.US);
        if (u.matches("(?i).*\\.m3u8(?:[?#].*)?$") || t.contains("mpegurl")) return "hls";
        if (u.matches("(?i).*\\.mpd(?:[?#].*)?$") || t.contains("dash+xml")) return "dash";
        if (u.matches("(?i).*\\.(mp4|m4v|webm|mov|mkv)(?:[?#].*)?$") || t.startsWith("video/")) return "mp4";
        if (u.matches("(?i).*\\.(mp3|m4a|aac|flac|opus|ogg)(?:[?#].*)?$") || t.startsWith("audio/")) return "audio";
        return "file";
    }

    private static String extFor(Item it) {
        String m = String.valueOf(it.url).replaceAll("(?i).*\\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|opus|ogg)(?:[?#].*)?$", "$1");
        if (m.length() <= 5 && !m.equals(it.url)) return "." + m.toLowerCase(Locale.US);
        return "mp4".equals(it.kind) ? ".mp4" : ".bin";
    }

    private static String safeName(String s) {
        String v = String.valueOf(s == null ? "SuperBox download" : s)
                .replaceAll("[\\\\/:*?\"<>|]+", " ").replaceAll("\\s+", " ").trim();
        if (v.isEmpty()) v = "SuperBox download";
        return v.length() > 90 ? v.substring(0, 90) : v;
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
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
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
