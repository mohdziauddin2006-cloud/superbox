package com.superbox.mobile.torrent;

import android.content.Context;
import android.util.Log;

import com.arthenica.ffmpegkit.FFmpegKit;
import com.arthenica.ffmpegkit.FFmpegKitConfig;
import com.arthenica.ffmpegkit.FFmpegSession;
import com.arthenica.ffmpegkit.ReturnCode;

import org.json.JSONArray;
import org.json.JSONObject;
import org.libtorrent4j.FileStorage;
import org.libtorrent4j.Priority;
import org.libtorrent4j.SessionManager;
import org.libtorrent4j.Sha1Hash;
import org.libtorrent4j.TorrentFlags;
import org.libtorrent4j.TorrentHandle;
import org.libtorrent4j.TorrentInfo;
import org.libtorrent4j.TorrentStatus;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Native Android torrent streaming engine powered by org.libtorrent4j:2.1.0-39
 * with optional Debrid instant resolution, sequential piece prioritization,
 * localhost HTTP 206 byte-range streaming, live FFmpegKit fMP4 remuxing, and
 * automatic 60-second idle cleanup.
 */
public final class TorrentEngine {

    private static final String TAG = "SuperBoxTorrent";
    private static final long IDLE_CLEANUP_MS = 60_000L;
    private static final String[] VIDEO_EXTS = new String[]{".mp4", ".mkv", ".webm", ".m4v", ".avi", ".mov", ".ts"};

    public interface DownloadProgressCb {
        void onProgress(long done, long total, long downloadRate, boolean pausedOrCancelled);
    }

    private static final class ActiveSession {
        final String token;
        final String infohash;
        final String magnet;
        final String torrentUrl;
        final String title;
        final File workDir;
        volatile String mode = "p2p"; // p2p | debrid
        volatile String state = "connecting"; // connecting | metadata | buffering | playing | error | stopped
        volatile String error = "";
        volatile String debridUrl = "";
        volatile String fileName = "";
        volatile String mimeType = "video/mp4";
        volatile long fileSize = 0L;
        volatile int fileIdx = -1;
        volatile long fileOffset = 0L;
        volatile int pieceLength = 0;
        volatile int firstPiece = 0;
        volatile int lastPiece = 0;
        volatile boolean remuxNeeded = false;
        volatile File mediaFile = null;
        volatile TorrentHandle handle = null;
        volatile long lastAccessAt = System.currentTimeMillis();
        final AtomicInteger activeStreams = new AtomicInteger(0);
        volatile boolean closed = false;

        ActiveSession(String token, String infohash, String magnet, String torrentUrl, String title, File workDir) {
            this.token = token;
            this.infohash = infohash;
            this.magnet = magnet;
            this.torrentUrl = torrentUrl;
            this.title = title;
            this.workDir = workDir;
        }
    }

    private final Context context;
    private final TorrentConfig config;
    private final File rootTempDir;
    private final Map<String, ActiveSession> sessionsByTok = new ConcurrentHashMap<>();
    private final Map<String, ActiveSession> sessionsByHash = new ConcurrentHashMap<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final ScheduledExecutorService reaper = Executors.newSingleThreadScheduledExecutor();
    private volatile int serverPort = 47821;

    private volatile SessionManager sessionMgr = null;
    private volatile boolean sessionStarted = false;
    private volatile boolean nativeUnavailable = false;
    private final Object ltLock = new Object();

    public TorrentEngine(Context ctx, TorrentConfig cfg) {
        this.context = ctx.getApplicationContext();
        this.config = cfg;
        this.rootTempDir = new File(this.context.getCacheDir(), "sb-torrent-streams");
        if (!rootTempDir.exists()) rootTempDir.mkdirs();
        reaper.scheduleWithFixedDelay(new Runnable() {
            @Override public void run() { sweepIdleSessions(); }
        }, 15, 15, TimeUnit.SECONDS);
    }

    public void setServerPort(int port) {
        if (port > 0) this.serverPort = port;
    }

    public void shutdown() {
        reaper.shutdownNow();
        for (String tok : sessionsByTok.keySet()) {
            stopSession(tok);
        }
        synchronized (ltLock) {
            if (sessionMgr != null && sessionStarted) {
                try { sessionMgr.stop(); } catch (Throwable ignored) {}
                sessionStarted = false;
            }
        }
    }

    private boolean ensureSessionStarted() {
        if (nativeUnavailable) return false;
        synchronized (ltLock) {
            if (sessionStarted && sessionMgr != null) return true;
            try {
                SessionManager sm = new SessionManager();
                sm.start();
                sessionMgr = sm;
                sessionStarted = true;
                return true;
            } catch (Throwable t) {
                nativeUnavailable = true;
                Log.w(TAG, "libtorrent4j native init unavailable, Debrid fallback only: " + t.getMessage());
                return false;
            }
        }
    }

    public JSONObject startPlay(JSONObject req) {
        String magnet = req == null ? "" : req.optString("magnet", "").trim();
        String torrentUrl = req == null ? "" : req.optString("torrentUrl", "").trim();
        String infohash = TorrentNormalize.normalizeInfohash(req == null ? "" : req.optString("infohash", ""));
        if (infohash.isEmpty() && !magnet.isEmpty()) infohash = TorrentNormalize.extractHashFromMagnet(magnet);
        if (magnet.isEmpty() && !infohash.isEmpty()) {
            magnet = TorrentNormalize.buildMagnet(infohash, req.optString("title", "SuperBox Stream"), null);
        }
        String title = req == null ? "Torrent Stream" : req.optString("title", "Torrent Stream");
        final int wantFileIdx = (req != null && req.has("fileIdx") && !req.isNull("fileIdx")) ? req.optInt("fileIdx", -1) : -1;
        final int wantSe = (req != null && req.has("season") && !req.isNull("season")) ? req.optInt("season", -1) : -1;
        final int wantEp = (req != null && req.has("episode") && !req.isNull("episode")) ? req.optInt("episode", -1) : -1;

        if (magnet.isEmpty() && torrentUrl.isEmpty() && infohash.isEmpty()) {
            return errJson("Magnet URI or infohash is required");
        }

        if (!infohash.isEmpty() && sessionsByHash.containsKey(infohash)) {
            ActiveSession existing = sessionsByHash.get(infohash);
            if (existing != null && !existing.closed && !"error".equals(existing.state)) {
                existing.lastAccessAt = System.currentTimeMillis();
                return statusJson(existing);
            }
        }

        String tok = UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        String keyHash = infohash.isEmpty() ? tok : infohash;
        File dir = new File(rootTempDir, tok);
        if (!dir.exists()) dir.mkdirs();
        final ActiveSession sess = new ActiveSession(tok, keyHash, magnet, torrentUrl, title, dir);
        sessionsByTok.put(tok, sess);
        if (!infohash.isEmpty()) sessionsByHash.put(infohash, sess);

        // 1. Try instant Debrid resolution if configured
        DebridClient.Resolved deb = DebridClient.resolveWithDebrid(magnet, wantFileIdx, config);
        if (deb != null && deb.streamUrl != null && !deb.streamUrl.isEmpty()) {
            sess.mode = "debrid";
            sess.debridUrl = deb.streamUrl;
            sess.fileName = deb.fileName;
            sess.mimeType = deb.mimeType;
            sess.fileSize = deb.sizeBytes;
            sess.state = "playing";
            return statusJson(sess);
        }

        // 2. Native libtorrent4j P2P fallback
        if (!ensureSessionStarted()) {
            sess.state = "error";
            sess.error = "Native torrent engine unavailable on this ABI and no Debrid service is configured.";
            return statusJson(sess);
        }

        workers.execute(new Runnable() {
            @Override public void run() {
                initNativeTorrent(sess, wantFileIdx, wantSe, wantEp);
            }
        });
        return statusJson(sess);
    }

    private void initNativeTorrent(ActiveSession sess, int wantFileIdx, int wantSe, int wantEp) {
        try {
            sess.state = "metadata";
            TorrentInfo ti = null;
            if (!sess.torrentUrl.isEmpty() && sess.torrentUrl.matches("(?i)^https?://.*")) {
                try {
                    byte[] tb = fetchBytes(sess.torrentUrl, 12000);
                    if (tb != null && tb.length > 64) ti = TorrentInfo.bdecode(tb);
                } catch (Throwable ignored) {}
            }
            if (ti == null && !sess.magnet.isEmpty()) {
                byte[] metaBytes = sessionMgr.fetchMagnet(sess.magnet, 20, new File(sess.workDir, "meta"));
                if (metaBytes != null && metaBytes.length > 16) ti = TorrentInfo.bdecode(metaBytes);
            }
            if (sess.closed) return;
            if (ti == null || !ti.isValid()) {
                sess.state = "error";
                sess.error = "Timed out resolving torrent metadata from DHT/peers.";
                return;
            }

            FileStorage fs = ti.files();
            int nFiles = fs.numFiles();
            int pickedIdx = pickTargetFile(fs, nFiles, wantFileIdx, wantSe, wantEp);
            if (pickedIdx < 0) {
                sess.state = "error";
                sess.error = "No playable video file found in torrent.";
                return;
            }

            Priority[] filePrios = Priority.array(Priority.IGNORE, nFiles);
            filePrios[pickedIdx] = Priority.TOP_PRIORITY;
            sessionMgr.download(ti, sess.workDir, null, filePrios, null, TorrentFlags.SEQUENTIAL_DOWNLOAD);

            TorrentHandle th = sessionMgr.find(ti.infoHash());
            if (th == null || !th.isValid()) {
                sess.state = "error";
                sess.error = "Could not attach torrent handle.";
                return;
            }
            th.setFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);
            sess.handle = th;

            String relPath = fs.filePath(pickedIdx);
            sess.fileIdx = pickedIdx;
            sess.fileName = fs.fileName(pickedIdx);
            sess.fileSize = fs.fileSize(pickedIdx);
            sess.fileOffset = fs.fileOffset(pickedIdx);
            sess.pieceLength = Math.max(16384, ti.pieceLength());
            sess.firstPiece = Math.max(0, fs.pieceIndexAtFile(pickedIdx));
            sess.lastPiece = Math.max(sess.firstPiece, fs.lastPieceIndexAtFile(pickedIdx));
            sess.mediaFile = new File(sess.workDir, relPath);
            sess.remuxNeeded = isRemuxCandidate(sess.fileName);
            sess.mimeType = mimeForFileName(sess.fileName);
            sess.state = "buffering";

            // Prioritize opening header + moov tail pieces immediately
            prioritizeWindow(sess, sess.firstPiece, 4);
            if (sess.lastPiece > sess.firstPiece + 1) {
                th.piecePriority(sess.lastPiece, Priority.TOP_PRIORITY);
                th.piecePriority(sess.lastPiece - 1, Priority.SIX);
            }

            long startWait = System.currentTimeMillis();
            while (!sess.closed && System.currentTimeMillis() - startWait < 25_000L) {
                if (th.havePiece(sess.firstPiece) && sess.mediaFile.isFile() && sess.mediaFile.length() > 0) {
                    sess.state = "playing";
                    return;
                }
                Thread.sleep(250L);
            }
            if (!sess.closed) sess.state = "playing";
        } catch (Throwable t) {
            if (!sess.closed) {
                sess.state = "error";
                sess.error = String.valueOf(t.getMessage());
                Log.w(TAG, "initNativeTorrent failed: " + t.getMessage());
            }
        }
    }

    private static int pickTargetFile(FileStorage fs, int nFiles, int wantIdx, int wantSe, int wantEp) {
        if (wantIdx >= 0 && wantIdx < nFiles) return wantIdx;
        int bestVid = -1;
        long bestVidSz = -1L;
        int bestAny = -1;
        long bestAnySz = -1L;
        for (int i = 0; i < nFiles; i++) {
            String name = fs.fileName(i);
            long sz = fs.fileSize(i);
            if (sz > bestAnySz) { bestAnySz = sz; bestAny = i; }
            if (isVideoExt(name)) {
                if (wantSe >= 0 && wantEp >= 0) {
                    int[] ep = TorrentNormalize.parseEpisodeInfo(name);
                    if (ep[0] == wantSe && ep[1] == wantEp) return i;
                }
                if (sz > bestVidSz) { bestVidSz = sz; bestVid = i; }
            }
        }
        return bestVid >= 0 ? bestVid : bestAny;
    }

    private void prioritizeWindow(ActiveSession sess, int pieceStart, int count) {
        TorrentHandle th = sess.handle;
        if (th == null || !th.isValid()) return;
        int p0 = Math.max(sess.firstPiece, pieceStart);
        int p1 = Math.min(sess.lastPiece, p0 + count);
        for (int p = p0; p <= p1; p++) {
            try {
                if (!th.havePiece(p)) {
                    th.piecePriority(p, p == p0 ? Priority.TOP_PRIORITY : Priority.SIX);
                }
            } catch (Throwable ignored) {}
        }
    }

    public JSONObject getStatus(String tokOrHash) {
        ActiveSession s = findSession(tokOrHash);
        if (s == null) return null;
        s.lastAccessAt = System.currentTimeMillis();
        return statusJson(s);
    }

    private ActiveSession findSession(String tokOrHash) {
        if (tokOrHash == null || tokOrHash.isEmpty()) return null;
        ActiveSession s = sessionsByTok.get(tokOrHash);
        if (s != null) return s;
        return sessionsByHash.get(tokOrHash.toLowerCase(Locale.US));
    }

    private JSONObject statusJson(ActiveSession s) {
        JSONObject j = new JSONObject();
        try {
            long dlSpeed = 0L;
            long ulSpeed = 0L;
            int peers = 0;
            int seeds = 0;
            double progress = "playing".equals(s.state) && "debrid".equals(s.mode) ? 1.0 : 0.0;
            if ("p2p".equals(s.mode) && s.handle != null && s.handle.isValid()) {
                try {
                    TorrentStatus st = s.handle.status();
                    dlSpeed = st.downloadPayloadRate();
                    ulSpeed = st.uploadPayloadRate();
                    peers = st.numPeers();
                    seeds = st.numSeeds();
                    if (s.fileSize > 0 && s.mediaFile != null && s.mediaFile.isFile()) {
                        progress = Math.min(1.0, Math.max(st.progress(), (double) s.mediaFile.length() / (double) s.fileSize));
                    } else {
                        progress = st.progress();
                    }
                } catch (Throwable ignored) {}
            }
            int pct = "playing".equals(s.state) && "debrid".equals(s.mode)
                    ? 100
                    : (int) Math.round(progress * 100.0);
            j.put("ok", !"error".equals(s.state));
            j.put("token", s.token);
            j.put("infohash", s.infohash);
            j.put("mode", s.mode);
            j.put("state", s.state);
            j.put("title", s.title);
            j.put("fileName", s.fileName);
            j.put("mimeType", s.mimeType);
            j.put("sizeBytes", s.fileSize);
            j.put("downloadSpeed", dlSpeed);
            j.put("uploadSpeed", ulSpeed);
            j.put("peers", peers);
            j.put("seeds", seeds);
            j.put("progress", progress);
            j.put("percent", pct);
            j.put("remuxed", s.remuxNeeded);
            j.put("streamUrl", "playing".equals(s.state) ? ("/api/torrent/stream/" + s.token) : "");
            j.put("rawUrl", "playing".equals(s.state) ? ("/api/torrent/raw/" + s.token) : "");
            if (!s.error.isEmpty()) j.put("error", s.error);
        } catch (Exception ignored) {}
        return j;
    }

    public boolean stopByInfohash(String hashOrTok) {
        return stopSession(hashOrTok);
    }

    public boolean stopSession(String tokOrHash) {
        ActiveSession s = findSession(tokOrHash);
        if (s == null) return false;
        s.closed = true;
        s.state = "stopped";
        sessionsByTok.remove(s.token);
        sessionsByHash.remove(s.infohash);
        if (s.handle != null && sessionMgr != null) {
            try { sessionMgr.remove(s.handle); } catch (Throwable ignored) {}
        }
        deleteTree(s.workDir);
        return true;
    }

    private void sweepIdleSessions() {
        long now = System.currentTimeMillis();
        for (ActiveSession s : sessionsByTok.values()) {
            if (s.activeStreams.get() <= 0 && (now - s.lastAccessAt) > IDLE_CLEANUP_MS) {
                Log.i(TAG, "Auto-cleaning idle torrent session " + s.token);
                stopSession(s.token);
            }
        }
    }

    // ---------------------------------------------------------------- SSE status + HTTP 206 streaming

    public void serveStatusSse(String tok, OutputStream out) throws IOException {
        String hdr = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: text/event-stream; charset=utf-8\r\n"
                + "Cache-Control: no-cache\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.UTF_8));
        out.flush();
        for (int i = 0; i < 300; i++) {
            JSONObject st = getStatus(tok);
            if (st == null) {
                out.write("data: {\"ok\":false,\"state\":\"missing\"}\n\n".getBytes(StandardCharsets.UTF_8));
                out.flush();
                break;
            }
            out.write(("data: " + st.toString() + "\n\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
            String state = st.optString("state", "");
            if ("error".equals(state) || "stopped".equals(state)) break;
            try { Thread.sleep(600L); } catch (InterruptedException e) { break; }
        }
    }

    public void serveStream(String tok, OutputStream out, Map<String, String> headers,
                            String method, boolean forceRaw) throws IOException {
        ActiveSession s = findSession(tok);
        if (s == null || s.closed) {
            writeSimple(out, 404, "application/json", "{\"ok\":false,\"error\":\"stream missing\"}");
            return;
        }
        s.lastAccessAt = System.currentTimeMillis();
        s.activeStreams.incrementAndGet();
        try {
            if ("debrid".equals(s.mode) && !s.debridUrl.isEmpty()) {
                proxyHttpRange(s.debridUrl, out, headers, method, s);
                return;
            }
            if (!forceRaw && s.remuxNeeded && !"HEAD".equalsIgnoreCase(method)) {
                if (serveFfmpegRemux(s, out)) return;
            }
            serveNativeFileRange(s, out, headers, method);
        } finally {
            s.lastAccessAt = System.currentTimeMillis();
            s.activeStreams.decrementAndGet();
        }
    }

    private boolean serveFfmpegRemux(ActiveSession s, OutputStream out) {
        String pipePath = null;
        FFmpegSession ffSess = null;
        try {
            pipePath = FFmpegKitConfig.registerNewFFmpegPipe(context);
            final String inputUrl = "http://127.0.0.1:" + serverPort + "/api/torrent/raw/" + s.token;
            final String[] args = new String[]{
                    "-y", "-re", "-i", inputUrl,
                    "-c:v", "copy",
                    "-c:a", "aac", "-b:a", "192k", "-ac", "2",
                    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                    "-f", "mp4", pipePath
            };
            ffSess = FFmpegKit.executeWithArgumentsAsync(args, null);
            String hdr = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: video/mp4\r\n"
                    + "Cache-Control: no-store\r\n"
                    + "Transfer-Encoding: chunked\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(hdr.getBytes(StandardCharsets.UTF_8));
            out.flush();

            try (FileInputStream pin = new FileInputStream(new File(pipePath))) {
                byte[] buf = new byte[32768];
                int n;
                while (!s.closed && (n = pin.read(buf)) > 0) {
                    s.lastAccessAt = System.currentTimeMillis();
                    writeChunk(out, buf, n);
                }
                out.write("0\r\n\r\n".getBytes(StandardCharsets.UTF_8));
                out.flush();
                return true;
            }
        } catch (Throwable t) {
            Log.w(TAG, "FFmpegKit live remux fallback to raw: " + t.getMessage());
            return false;
        } finally {
            if (ffSess != null) {
                try { FFmpegKit.cancel(ffSess.getSessionId()); } catch (Throwable ignored) {}
            }
            if (pipePath != null) {
                try { FFmpegKitConfig.closeFFmpegPipe(pipePath); } catch (Throwable ignored) {}
            }
        }
    }

    private void serveNativeFileRange(ActiveSession s, OutputStream out, Map<String, String> headers,
                                      String method) throws IOException {
        long deadline = System.currentTimeMillis() + 25_000L;
        while ((s.mediaFile == null || !s.mediaFile.isFile() || s.fileSize <= 0)
                && !s.closed && System.currentTimeMillis() < deadline) {
            try { Thread.sleep(200L); } catch (InterruptedException e) { break; }
        }
        if (s.mediaFile == null || !s.mediaFile.isFile() || s.fileSize <= 0) {
            writeSimple(out, 503, "application/json", "{\"ok\":false,\"error\":\"torrent buffering\"}");
            return;
        }
        long total = s.fileSize;
        long start = 0L;
        long end = total - 1L;
        boolean ranged = false;
        String range = headers == null ? null : headers.get("range");
        if (range != null && range.startsWith("bytes=")) {
            String spec = range.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                String a = spec.substring(0, dash).trim();
                String b = spec.substring(dash + 1).trim();
                try {
                    if (a.isEmpty()) {
                        long suf = Long.parseLong(b);
                        start = Math.max(0L, total - suf);
                    } else {
                        start = Long.parseLong(a);
                        if (!b.isEmpty()) end = Long.parseLong(b);
                    }
                    ranged = true;
                } catch (Exception ignored) {}
            }
        }
        if (start < 0) start = 0;
        if (start >= total) {
            out.write(("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + total
                    + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
            return;
        }
        if (end >= total) end = total - 1;
        long len = end - start + 1L;
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(ranged ? "206 Partial Content" : "200 OK").append("\r\n");
        h.append("Content-Type: ").append(s.mimeType).append("\r\n");
        h.append("Content-Length: ").append(len).append("\r\n");
        h.append("Accept-Ranges: bytes\r\n");
        h.append("Cache-Control: no-store\r\n");
        h.append("Access-Control-Allow-Origin: *\r\n");
        if (ranged) h.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        h.append("Connection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        if ("HEAD".equalsIgnoreCase(method)) return;

        long curPos = start;
        byte[] buf = new byte[65536];
        try (RandomAccessFile raf = new RandomAccessFile(s.mediaFile, "r")) {
            while (curPos <= end && !s.closed) {
                s.lastAccessAt = System.currentTimeMillis();
                int pLen = Math.max(16384, s.pieceLength);
                int pieceIdx = (int) ((s.fileOffset + curPos) / pLen);
                prioritizeWindow(s, pieceIdx, 8);
                long pWait = System.currentTimeMillis() + 30_000L;
                while (s.handle != null && s.handle.isValid() && !s.handle.havePiece(pieceIdx)
                        && !s.closed && System.currentTimeMillis() < pWait) {
                    try { Thread.sleep(150L); } catch (InterruptedException e) { break; }
                }
                if (s.closed) break;
                raf.seek(curPos);
                int want = (int) Math.min(buf.length, (end - curPos) + 1L);
                int n = raf.read(buf, 0, want);
                if (n <= 0) {
                    try { Thread.sleep(120L); } catch (InterruptedException e) { break; }
                    continue;
                }
                out.write(buf, 0, n);
                curPos += n;
            }
            out.flush();
        }
    }

    private void proxyHttpRange(String upstream, OutputStream out, Map<String, String> headers,
                                String method, ActiveSession s) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(upstream).openConnection();
        c.setConnectTimeout(10000);
        c.setReadTimeout(25000);
        c.setInstanceFollowRedirects(true);
        c.setRequestMethod("HEAD".equalsIgnoreCase(method) ? "HEAD" : "GET");
        String rng = headers == null ? null : headers.get("range");
        if (rng != null && !rng.isEmpty()) c.setRequestProperty("Range", rng);
        int code = c.getResponseCode();
        String ct = c.getContentType() != null ? c.getContentType() : "video/mp4";
        long cl = c.getContentLengthLong();
        String cr = c.getHeaderField("Content-Range");
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(code == 206 ? "206 Partial Content" : (code + " OK")).append("\r\n");
        h.append("Content-Type: ").append(ct).append("\r\n");
        if (cl >= 0) h.append("Content-Length: ").append(cl).append("\r\n");
        if (cr != null && !cr.isEmpty()) h.append("Content-Range: ").append(cr).append("\r\n");
        h.append("Accept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        if ("HEAD".equalsIgnoreCase(method)) { c.disconnect(); return; }
        try (InputStream in = (code >= 200 && code < 400) ? c.getInputStream() : c.getErrorStream()) {
            if (in != null) {
                byte[] buf = new byte[65536];
                int n;
                while (!s.closed && (n = in.read(buf)) > 0) {
                    s.lastAccessAt = System.currentTimeMillis();
                    out.write(buf, 0, n);
                }
                out.flush();
            }
        } finally {
            c.disconnect();
        }
    }

    // ---------------------------------------------------------------- download for offline manager

    public long downloadToFile(String magnetOrUrl, String infohash, int fileIdx, int season, int episode,
                               File destFile, DownloadProgressCb cb) throws Exception {
        DebridClient.Resolved deb = DebridClient.resolveWithDebrid(magnetOrUrl, fileIdx, config);
        if (deb != null && deb.streamUrl != null && !deb.streamUrl.isEmpty()) {
            return streamUrlToFile(deb.streamUrl, destFile, cb);
        }
        if (!ensureSessionStarted()) {
            throw new IOException("Native libtorrent4j engine unavailable and no Debrid key configured");
        }
        String mag = magnetOrUrl;
        TorrentInfo ti = null;
        if (mag.matches("(?i)^https?://.*")) {
            byte[] tb = fetchBytes(mag, 15000);
            if (tb != null && tb.length > 64) ti = TorrentInfo.bdecode(tb);
        }
        if (ti == null) {
            if (!mag.toLowerCase(Locale.US).startsWith("magnet:") && infohash != null && !infohash.isEmpty()) {
                mag = TorrentNormalize.buildMagnet(infohash, "Download", null);
            }
            byte[] mb = sessionMgr.fetchMagnet(mag, 25, new File(destFile.getParentFile(), "meta"));
            if (mb != null && mb.length > 16) ti = TorrentInfo.bdecode(mb);
        }
        if (ti == null || !ti.isValid()) throw new IOException("Torrent metadata timed out");

        FileStorage fs = ti.files();
        int idx = pickTargetFile(fs, fs.numFiles(), fileIdx, season, episode);
        if (idx < 0) throw new IOException("No video file in torrent");

        File dlWork = new File(destFile.getParentFile(), "swarm");
        if (!dlWork.exists()) dlWork.mkdirs();
        Priority[] prios = Priority.array(Priority.IGNORE, fs.numFiles());
        prios[idx] = Priority.TOP_PRIORITY;
        sessionMgr.download(ti, dlWork, null, prios, null, TorrentFlags.SEQUENTIAL_DOWNLOAD);
        TorrentHandle th = sessionMgr.find(ti.infoHash());
        if (th == null || !th.isValid()) throw new IOException("Torrent handle invalid");

        File src = new File(dlWork, fs.filePath(idx));
        long total = fs.fileSize(idx);
        try {
            while (true) {
                TorrentStatus st = th.status();
                long done = st.totalWantedDone();
                if (cb != null) cb.onProgress(done, total, st.downloadPayloadRate(), false);
                if (st.isFinished() || (total > 0 && done >= total && src.isFile() && src.length() >= total)) break;
                Thread.sleep(500L);
            }
            if (destFile.exists()) destFile.delete();
            if (!src.renameTo(destFile)) {
                try (FileInputStream in = new FileInputStream(src); OutputStream o = new java.io.FileOutputStream(destFile)) {
                    byte[] b = new byte[65536];
                    int n;
                    while ((n = in.read(b)) > 0) o.write(b, 0, n);
                }
            }
            return destFile.length();
        } finally {
            try { sessionMgr.remove(th); } catch (Throwable ignored) {}
            deleteTree(dlWork);
        }
    }

    private static long streamUrlToFile(String url, File dest, DownloadProgressCb cb) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(12000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(true);
        long total = c.getContentLengthLong();
        long done = 0L;
        try (InputStream in = c.getInputStream(); OutputStream out = new java.io.FileOutputStream(dest)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                done += n;
                if (cb != null) cb.onProgress(done, total, 0L, false);
            }
        } finally {
            c.disconnect();
        }
        return done;
    }

    // ---------------------------------------------------------------- helpers

    private static JSONObject errJson(String msg) {
        JSONObject j = new JSONObject();
        try { j.put("ok", false).put("state", "error").put("error", msg); } catch (Exception ignored) {}
        return j;
    }

    private static void writeChunk(OutputStream out, byte[] buf, int n) throws IOException {
        out.write((Integer.toHexString(n) + "\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(buf, 0, n);
        out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
    }

    private static void writeSimple(OutputStream out, int code, String type, String body) throws IOException {
        byte[] raw = body.getBytes(StandardCharsets.UTF_8);
        String h = "HTTP/1.1 " + code + " Error\r\nContent-Type: " + type + "\r\nContent-Length: " + raw.length
                + "\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.UTF_8));
        out.write(raw);
        out.flush();
    }

    private static boolean isVideoExt(String name) {
        if (name == null) return false;
        String l = name.toLowerCase(Locale.US);
        for (String ext : VIDEO_EXTS) if (l.endsWith(ext)) return true;
        return false;
    }

    private static boolean isRemuxCandidate(String name) {
        if (name == null) return false;
        return name.toLowerCase(Locale.US).matches(".*\\.(?:mkv|avi|flv|wmv|ts)$");
    }

    private static String mimeForFileName(String name) {
        if (name == null) return "video/mp4";
        String l = name.toLowerCase(Locale.US);
        if (l.endsWith(".webm")) return "video/webm";
        if (l.endsWith(".mkv")) return "video/x-matroska";
        return "video/mp4";
    }

    private static byte[] fetchBytes(String urlStr, int tmoMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setConnectTimeout(tmoMs);
        c.setReadTimeout(tmoMs);
        c.setInstanceFollowRedirects(true);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > 8 * 1024 * 1024) break;
            }
            return bos.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        f.delete();
    }
}
