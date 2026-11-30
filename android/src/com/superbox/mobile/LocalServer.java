package com.superbox.mobile;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PushbackInputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocketFactory;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * A tiny loopback HTTP bridge for the WebView UI.
 *
 * It serves the packaged mobile UI, signs Spotlight catalogue API calls, and proxies
 * media through a parallel range reader so large MP4 indexes arrive quickly.
 * The server only listens on 127.0.0.1 and is destroyed with the Activity.
 */
public class LocalServer {

    private static final String TAG = "SuperBoxServer";
    private static final String API_BASE = "https://h5-api.aoneroom.com/wefeed-h5api-bff";
    private static final String SITE = "https://movieboxph.org";
    private static final String TMDB_KEY = "3104601db7b49ab8140edd482412445a";
    private static final String UA = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
    private static final int START_PORT = 47821;
    private static final int END_PORT = 47832;
    private static final long WINDOW = 8L * 1024L * 1024L;
    // Small chunks matter more than total window size: the renderer cannot
    // decode anything until the first chunk is flushed, so 512 KB pieces kept
    // the spinner up for the whole first download.
    private static final int CHUNK = 128 * 1024;
    // The CDN throttles each TCP connection to roughly 20-100 KB/s. More
    // sockets are the only way to fill a mobile pipe: measured 8 sockets
    // ~= 286 KB/s, 16 ~= 788 KB/s, 24 ~= 1.0 MB/s on the reference stream.
    private static final int PARALLEL = 24;
    private static final long CHUNK_CACHE_LIMIT = 56L * 1024L * 1024L;
    private static final long API_CACHE_MS = 8L * 60L * 1000L;
    private static final long IMAGE_CACHE_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final long PAGE_CACHE_MS = 15L * 60L * 1000L;
    private static final long HLS_CACHE_MS = 20L * 1000L;
    private static final long TMDB_CACHE_MS = 12L * 60L * 60L * 1000L;

    private final Context context;
    private final VpnManager vpn;
    private final DownloadManager downloads;
    private final ExecutorService clients = Executors.newCachedThreadPool();
    /* Access-ordered maps are LRU: the oldest entry is evicted first and the
       byte budget below keeps page/image bodies from growing without bound.
       The previous plain HashMaps only cleared wholesale at a count limit,
       which could briefly hold 180 multi-megabyte pages. */
    private final LinkedHashMap<String, Meta> metaCache =
            new LinkedHashMap<>(64, 0.75f, true);
    private final LinkedHashMap<String, CacheEntry> apiCache =
            new LinkedHashMap<>(128, 0.75f, true);
    private final Map<String, byte[]> assetCache = new HashMap<>();
    private final LinkedHashMap<String, byte[]> chunkCache =
            new LinkedHashMap<>(64, 0.75f, true);
    private final Map<String, String[]> dohCache = new HashMap<>();
    private static final long DOH_CACHE_MS = 15L * 60L * 1000L;
    private final String token;
    private final File diskDir;
    private final SecureRandom random = new SecureRandom();
    private ServerSocket socket;
    private volatile boolean running;
    private long chunkCacheBytes;
    private long apiCacheBytes;
    private int diskWrites;

    private static final int META_CACHE_MAX = 160;
    private static final int API_CACHE_MAX = 260;
    private static final long API_CACHE_BYTES = 48L * 1024L * 1024L;

    public LocalServer(Context context, VpnManager vpn) {
        this.context = context.getApplicationContext();
        this.vpn = vpn;
        this.token = newToken();
        this.diskDir = new File(this.context.getCacheDir(), "sb-cache");
        if (!diskDir.exists()) diskDir.mkdirs();
        this.downloads = new DownloadManager(this.context, new DownloadManager.Net() {
            @Override
            public HttpURLConnection open(String url, String referer, String range, boolean direct)
                    throws IOException {
                return openLane(url, referer, range, direct);
            }
        });
        this.downloads.setResolver(new DownloadManager.Resolver() {
            @Override
            public JSONObject resolve(DownloadManager.Item it) throws Exception {
                return resolveFreshStream(it);
            }
        });
    }

    /** Session token injected into index.html; every privileged route needs it. */
    public String getToken() {
        return token;
    }

    private String newToken() {
        byte[] raw = new byte[24];
        random.nextBytes(raw);
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    public int start() throws IOException {
        ServerSocket ss = null;
        for (int p = START_PORT; p <= END_PORT; p++) {
            try {
                ServerSocket candidate = new ServerSocket();
                candidate.setReuseAddress(true);
                candidate.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), p), 32);
                ss = candidate;
                break;
            } catch (IOException ignored) {
            }
        }
        if (ss == null) {
            ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 32);
        }
        socket = ss;
        running = true;
        Thread accept = new Thread(new Runnable() {
            @Override public void run() { acceptLoop(); }
        }, "superbox-http");
        accept.setDaemon(true);
        accept.start();
        Thread warm = new Thread(new Runnable() {
            @Override public void run() { warmUp(); }
        }, "superbox-warm");
        warm.setDaemon(true);
        warm.start();
        return ss.getLocalPort();
    }

    /* First paint should never wait on the network. Fetch the home payload
       into the persistent cache as soon as the bridge starts. */
    private void warmUp() {
        try {
            String cacheKey = "api:/api/home?|" + SITE + "/";
            if (diskGet(cacheKey, API_CACHE_MS) == null && apiCacheGet(cacheKey, API_CACHE_MS) == null) {
                byte[] body = httpGetJsonBytes(API_BASE + "/home", SITE + "/", 12000);
                if (body != null && body.length > 0 && isValidApiSuccess(body)) {
                    apiCachePut(cacheKey, body);
                    Log.i(TAG, "warm-up cached home (" + body.length + " bytes)");
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "warm-up: " + e.getMessage());
        }
    }

    public void stop() {
        running = false;
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
        }
        clients.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            try {
                final Socket client = socket.accept();
                clients.execute(new Runnable() {
                    @Override public void run() { handle(client); }
                });
            } catch (IOException e) {
                if (running) Log.w(TAG, "accept: " + e.getMessage());
            }
        }
    }

    private void handle(Socket client) {
        long started = System.currentTimeMillis();
        try {
            client.setSoTimeout(45000);
            BufferedInputStream in = new BufferedInputStream(client.getInputStream(), 16384);
            OutputStream out = new BufferedOutputStream(client.getOutputStream(), 65536);

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] first = requestLine.split(" ");
            if (first.length < 2) return;
            String method = first[0];
            String target = first[1];

            Map<String, String> headers = new HashMap<>();
            String line;
            int safety = 0;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                            line.substring(colon + 1).trim());
                }
                if (++safety > 120) break;
            }

            if ("CONNECT".equalsIgnoreCase(method)) {
                tunnel(client, in, out, target);
                return;
            }
            /* A WebView proxy sends plain-HTTP requests in absolute-URI form.
               They must be forwarded through the same route, not parsed as a
               local path. */
            if (target.startsWith("http://")) {
                forwardAbsolute(in, out, method, target, headers);
                return;
            }

            if ("OPTIONS".equalsIgnoreCase(method)) {
                send(out, 204, "text/plain", new byte[0], null);
                return;
            }

            String path = target;
            String query = "";
            int qmark = target.indexOf('?');
            if (qmark >= 0) {
                path = target.substring(0, qmark);
                query = target.substring(qmark + 1);
            }
            Map<String, String> qs = parseQuery(query);

            boolean guarded = needsToken(path);
            if (guarded) {
                String supplied = qs.get("t");
                if (supplied == null || supplied.isEmpty()) supplied = headers.get("x-superbox-token");
                if (!token.equals(supplied)) {
                    send(out, 403, "application/json", bytes("{\"error\":\"forbidden\"}"),
                            "Cache-Control: no-store\r\n");
                    return;
                }
            }

            if ("/health".equals(path)) {
                send(out, 200, "application/json", bytes("{\"ok\":true,\"server\":\"SuperBox\"}"),
                        "Cache-Control: no-store\r\n");
                return;
            }
            if ("/favicon.ico".equals(path)) {
                send(out, 204, "image/x-icon", new byte[0], null);
                return;
            }

            /* Offline library. Deliberately un-tokened: <video> and the HLS
               loader cannot attach a session token to every segment request. */
            if (path.startsWith("/offline/")) {
                boolean served = false;
                try {
                    served = downloads.serve(out, path, headers.get("range"));
                } catch (Exception e) {
                    Log.w(TAG, "offline serve: " + e.getMessage());
                }
                if (!served) {
                    send(out, 404, "application/json", bytes("{\"error\":\"offline item not found\"}"),
                            "Cache-Control: no-store\r\n");
                }
                return;
            }

            /* Downloads + Soul-style sniffer control plane. */
            if (path.startsWith("/api/dl") || path.startsWith("/api/sniff")) {
                handleDownloads(out, in, headers, path);
                return;
            }

            /* Shield control plane. Must stay reachable while the tunnel is
               offline - this is what the gate UI polls. */
            if (path.startsWith("/api/vpn/")) {
                handleVpn(out, path, qs);
                return;
            }

            /* Shield routing: prefer the active WARP / regional relay when
               ready, and gracefully fall back to direct instead of failing
               with 503 while connecting, switching regions, or repairing. */

            if ("/reading/net".equals(path)) {
                byte[] body = readRequestBody(in, headers);
                handleReadingNet(out, body);
                return;
            }
            if ("/img".equals(path)) {
                String iu = qs.get("u");
                if (iu == null || iu.isEmpty()) iu = qs.get("url");
                handleImage(out, iu, qs.get("ref"));
                return;
            }
            if ("/page".equals(path)) {
                handlePage(out, qs.get("url"), qs.get("ref"));
                return;
            }
            if ("/extract".equals(path)) {
                handleExtract(out, qs.get("url"), qs.get("title"));
                return;
            }
            if (path.startsWith("/tmdb/3/")) {
                handleTmdb(out, path, stripToken(query));
                return;
            }
            /* Soul-style sniffer: only full-video manifests / streams enter here;
               raw segments are automatically filtered out by DownloadManager.sniff. */
            if ("/stream".equals(path) || "/raw".equals(path)
                    || "/hls".equals(path) || "/dash".equals(path)) {
                String su = qs.get("url");
                if (su != null && !su.isEmpty()) {
                    String sKind = "/hls".equals(path) ? "hls" : ("/dash".equals(path) ? "dash" : "");
                    downloads.sniff(su, qs.get("title"), sKind);
                }
            }
            if ("/stream".equals(path) || "/raw".equals(path)) {
                handleStream(out, headers, qs.get("url"), qs.get("ref"));
                return;
            }
            if ("/hls".equals(path)) {
                handleHls(out, qs.get("url"), qs.get("ref"));
                return;
            }
            if ("/hlsseg".equals(path)) {
                handleSegment(out, headers, qs.get("url"), qs.get("ref"), null);
                return;
            }
            if ("/dash".equals(path)) {
                handleDash(out, qs.get("url"), qs.get("ref"));
                return;
            }
            if ("/dashseg".equals(path)) {
                handleSegment(out, headers, qs.get("url"), qs.get("ref"), "video/mp4");
                return;
            }
            if (path.startsWith("/api/")) {
                handleApi(out, path, qs);
                return;
            }
            serveAsset(out, path);
        } catch (Exception e) {
            Log.w(TAG, "request failed in " + (System.currentTimeMillis() - started) + "ms: " + e.getMessage());
        } finally {
            try { client.close(); } catch (IOException ignored) {}
        }
    }

    // ------------------------------------------------------------ reading net

    /* The reading bridge reaches provider APIs that need a specific header
       (ToonSutra auth, AllManga GraphQL). Only reading hosts are allowed and
       the request headers are sanitized, so this can never become a general
       purpose proxy. */
    private static final Pattern READING_HOST_RE = Pattern.compile(
            "(^|\\.)(asurascans\\.com|asuracomic\\.net|flamecomics\\.xyz|vortexscans\\.org|"
            + "hivetoons\\.org|comix\\.to|manhuaus\\.club|nelomanga\\.net|tappytoon\\.com|"
            + "tapas\\.io|allmanga\\.to|allanime\\.day|mangafire\\.to|toonsutra\\.com|"
            + "hentai20\\.io|nhentai\\.net|mangadex\\.org|mangadex\\.network|webtoons\\.com|naver\\.com|"
            + "mangapark\\.net|batoto\\.com)$", Pattern.CASE_INSENSITIVE);

    private static byte[] readRequestBody(InputStream in, Map<String, String> headers)
            throws IOException {
        int len = 0;
        try {
            len = Integer.parseInt(String.valueOf(headers.get("content-length")));
        } catch (Exception ignored) {}
        if (len <= 0) return new byte[0];
        if (len > 2 * 1024 * 1024) throw new IOException("request body too large");
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) break;
            off += n;
        }
        return buf;
    }

    private void handleReadingNet(OutputStream out, byte[] raw) throws IOException {
        JSONObject p;
        try {
            p = new JSONObject(new String(raw, java.nio.charset.StandardCharsets.UTF_8));
        } catch (Exception e) {
            sendJson(out, 400, "{\"ok\":false,\"error\":\"bad json\"}");
            return;
        }
        String netUrl = p.optString("url", "");
        String host = hostOf(netUrl);
        if (host == null || !READING_HOST_RE.matcher(host).find()) {
            sendJson(out, 403, "{\"ok\":false,\"error\":\"host not allowed\"}");
            return;
        }
        String method = p.optString("method", "GET").toUpperCase(Locale.US);
        if (!"GET".equals(method) && !"POST".equals(method)) {
            sendJson(out, 400, "{\"ok\":false,\"error\":\"method not allowed\"}");
            return;
        }
        List<Proxy> chain = buildRouteChain(netUrl);
        Exception lastErr = null;
        for (int ri = 0; ri < chain.size(); ri++) {
            Proxy px = chain.get(ri);
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(netUrl).openConnection(px);
                c.setConnectTimeout(px == Proxy.NO_PROXY ? 10000 : 12000);
                c.setReadTimeout(24000);
                c.setInstanceFollowRedirects(true);
                c.setUseCaches(false);
                c.setRequestMethod(method);
                boolean mangadex = "api.mangadex.org".equalsIgnoreCase(host);
                c.setRequestProperty("User-Agent", mangadex
                        ? "SuperBox/1.3 (+https://github.com/mohdziauddin2006-cloud/superbox)" : UA);
                c.setRequestProperty("Accept", "application/json,text/plain;q=0.9,*/*;q=0.8");
                c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
                c.setRequestProperty("Accept-Encoding", "gzip, identity");
                c.setRequestProperty("Cache-Control", "no-cache");
                c.setRequestProperty("Connection", "close");
                JSONObject wanted = p.optJSONObject("headers");
                if (wanted != null) {
                    java.util.Iterator<String> keys = wanted.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        if (!k.matches("(?i)accept|accept-language|authorization|auth|os|user-agent|content-type|x-[a-z0-9-]{1,60}")) continue;
                        String v = wanted.optString(k, "");
                        if (v.isEmpty() || v.length() > 4096 || v.indexOf('\r') >= 0 || v.indexOf('\n') >= 0) continue;
                        c.setRequestProperty(k, v);
                    }
                }
                String origin = "https://www.toonsutra.com/";
                if (host.endsWith("allanime.day") || host.endsWith("allmanga.to")) origin = "https://allmanga.to/";
                else if (host.endsWith("mangadex.org")) origin = "https://mangadex.org/";
                else if (host.equals("tapas.io") || host.endsWith(".tapas.io")) origin = "https://tapas.io/";
                else {
                    try { origin = new URL(netUrl).getProtocol() + "://" + host + "/"; } catch (Exception ignored) {}
                }
                c.setRequestProperty("Referer", origin);
                c.setRequestProperty("Origin", origin.replaceAll("/$", ""));
                if ("POST".equals(method)) {
                    c.setDoOutput(true);
                    byte[] body = p.optString("body", "").getBytes(java.nio.charset.StandardCharsets.UTF_8);
                    c.setFixedLengthStreamingMode(body.length);
                    OutputStream os = c.getOutputStream();
                    os.write(body);
                    os.close();
                }
                int code = c.getResponseCode();
                InputStream is = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
                byte[] bodyBytes = is == null ? new byte[0] : readHttpBody(c, is, 8 * 1024 * 1024);
                if (code >= 500 && ri + 1 < chain.size()) continue;
                JSONObject j = new JSONObject();
                j.put("ok", code >= 200 && code < 300);
                j.put("status", code);
                j.put("url", netUrl);
                j.put("contentType", String.valueOf(c.getContentType()));
                j.put("body", new String(bodyBytes, java.nio.charset.StandardCharsets.UTF_8));
                sendJson(out, 200, j.toString());
                return;
            } catch (Exception e) {
                lastErr = e;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        Log.w(TAG, "reading net " + host + ": " + (lastErr == null ? "failed" : lastErr.getMessage()));
        JSONObject j = new JSONObject();
        try {
            j.put("ok", false);
            j.put("error", lastErr == null ? "failed" : String.valueOf(lastErr.getMessage()));
        } catch (Exception ignored) {}
        sendJson(out, 502, j.toString());
    }

    // ---------------------------------------------------------------- VPN

    private void handleDownloads(OutputStream out, InputStream in,
                                 Map<String, String> headers, String path)
            throws IOException {
        try {
            if ("/api/dl".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("items", downloads.list())
                        .put("config", downloads.getConfig()).toString());
                return;
            }
            if ("/api/dl/config".equals(path)) {
                String cl = headers.get("content-length");
                if ((cl == null || "0".equals(cl.trim())) && headers.get("transfer-encoding") == null) {
                    sendJson(out, 200, new JSONObject().put("ok", true)
                            .put("config", downloads.getConfig()).toString());
                    return;
                }
            }
            if ("/api/sniff".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("items", downloads.sniffList()).toString());
                return;
            }
            byte[] body = readRequestBody(in, headers);
            String raw = new String(body, "UTF-8");
            JSONObject p = new JSONObject();
            if (raw.trim().startsWith("{")) {
                try { p = new JSONObject(raw); } catch (Exception ignored) {}
            }
            String id = p.optString("id", "");
            if ("/api/dl/config".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("config", downloads.setConfig(p)).toString());
                return;
            }
            if ("/api/dl/pause-all".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("items", downloads.pauseAll()).toString());
                return;
            }
            if ("/api/dl/resume-all".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("items", downloads.resumeAll()).toString());
                return;
            }
            if ("/api/dl/start".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("item", downloads.start(p)).toString());
                return;
            }
            if ("/api/dl/probe".equals(path)) {
                sendJson(out, 200, downloads.probeForPicker(p).toString());
                return;
            }
            if ("/api/dl/pause".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("item", downloads.pause(id)).toString());
                return;
            }
            if ("/api/dl/resume".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("item", downloads.resume(id)).toString());
                return;
            }
            if ("/api/dl/cancel".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", true)
                        .put("item", downloads.cancel(id)).toString());
                return;
            }
            if ("/api/dl/delete".equals(path)) {
                sendJson(out, 200, new JSONObject().put("ok", downloads.delete(id)).toString());
                return;
            }
            if ("/api/sniff/add".equals(path)) {
                JSONObject hit = downloads.sniff(p);
                sendJson(out, 200, new JSONObject().put("ok", true).put("item", hit == null ? JSONObject.NULL : hit).toString());
                return;
            }
            if ("/api/sniff/clear".equals(path)) {
                downloads.clearSniff();
                sendJson(out, 200, new JSONObject().put("ok", true).toString());
                return;
            }
            sendJson(out, 404, "{\"ok\":false,\"error\":\"unknown download route\"}");
        } catch (Exception e) {
            sendJson(out, 500, "{\"ok\":false,\"error\":"
                    + JSONObject.quote(String.valueOf(e.getMessage())) + "}");
        }
    }

    private void handleVpn(OutputStream out, String path, Map<String, String> qs)
            throws IOException {
        if (vpn == null) {
            sendJson(out, 503, "{\"ok\":false,\"state\":\"unavailable\",\"error\":\"Shield is not initialised\"}");
            return;
        }
        String region = qs.get("region");
        if (region == null || region.isEmpty()) region = qs.get("r");
        try {
            if ("/api/vpn/status".equals(path)) {
                sendJson(out, 200, vpn.status().toString());
                return;
            }
            if ("/api/vpn/off".equals(path)) {
                sendJson(out, 200, vpn.off().toString());
                return;
            }
            if ("/api/vpn/on".equals(path)) {
                sendJson(out, 200, vpn.enable(region).toString());
                return;
            }
            if ("/api/vpn/ping".equals(path)) {
                sendJson(out, 200, vpn.measurePing().toString());
                return;
            }
            if ("/api/vpn/switch".equals(path)) {
                sendJson(out, 200, vpn.switchRegion(region).toString());
                return;
            }
            if ("/api/vpn/reconnect".equals(path)) {
                sendJson(out, 200, vpn.reconnect(region).toString());
                return;
            }
            if ("/api/vpn/ensure".equals(path)) {
                sendJson(out, 200, vpn.ensure(region).toString());
                return;
            }
            sendJson(out, 404, "{\"ok\":false,\"error\":\"unknown vpn route\"}");
        } catch (Exception e) {
            Log.w(TAG, "vpn route " + path + ": " + e.getMessage());
            sendJson(out, 200, vpn.status().toString());
        }
    }

    // ---------------------------------------------------------------- API

    private static String cleanParam(String v) {
        if (v == null) return "";
        String t = v.trim();
        if ("undefined".equalsIgnoreCase(t) || "null".equalsIgnoreCase(t)) return "";
        return t;
    }

    private static String param(Map<String, String> qs, String a, String b) {
        String v = cleanParam(qs.get(a));
        if (!v.isEmpty()) return v;
        return b == null ? "" : cleanParam(qs.get(b));
    }

    private void handleApi(OutputStream out, String path, Map<String, String> qs) throws IOException {
        String upstreamPath;
        String ref = SITE + "/";
        String keyQuery = "";

        String sid = param(qs, "subjectId", "id");
        String dp = param(qs, "detailPath", "dp");
        String titleHint = cleanParam(qs.get("title"));
        String seParam = cleanParam(qs.get("se"));
        String epParam = cleanParam(qs.get("ep"));

        if ("/api/home".equals(path)) {
            upstreamPath = "/home";
        } else if ("/api/trending".equals(path)) {
            upstreamPath = "/subject/trending";
            keyQuery = buildQuery(qs, "page", "perPage", "tabId");
        } else if ("/api/detail".equals(path) || "/api/episodes".equals(path)) {
            if (sid.isEmpty() && dp.isEmpty() && titleHint.isEmpty()) {
                sendJson(out, 400, "{\"code\":400,\"message\":\"missing subjectId\",\"data\":null}");
                return;
            }
            byte[] detailBody = resolveDetailBytes(sid, dp, seParam.isEmpty() ? "0" : seParam, titleHint);
            if (detailBody == null || !hasDetailSubject(detailBody)) {
                sendJson(out, 502, "{\"code\":502,\"message\":\"title detail unavailable\",\"data\":null}");
                return;
            }
            detailBody = enrichDetailPayload(detailBody);
            if ("/api/episodes".equals(path)) {
                byte[] epBody = buildEpisodesPayload(detailBody, sid, dp);
                send(out, 200, "application/json; charset=utf-8", epBody,
                        "Cache-Control: private, max-age=60\r\nX-SuperBox-Cache: MISS\r\n");
                return;
            }
            send(out, 200, "application/json; charset=utf-8", detailBody,
                    "Cache-Control: private, max-age=60\r\nX-SuperBox-Cache: MISS\r\n");
            return;
        } else if ("/api/play".equals(path)) {
            if (sid.isEmpty() && dp.isEmpty()) {
                sendJson(out, 400, "{\"code\":400,\"message\":\"missing subjectId/detailPath\",\"data\":null}");
                return;
            }
            if (dp.isEmpty() && !sid.isEmpty()) {
                dp = resolveDetailPath(sid, titleHint);
            }
            String se = seParam.isEmpty() ? "0" : seParam;
            String ep = epParam.isEmpty() ? "0" : epParam;
            ref = detailUrl(dp);
            String playQuery = buildPairQuery("subjectId", sid, "detailPath", dp, "se", se, "ep", ep);
            String playCacheKey = "api:/api/play?" + playQuery + "|" + ref;
            CacheEntry playHit = apiCacheGet(playCacheKey, 45000L);
            if (playHit != null) {
                send(out, 200, "application/json; charset=utf-8", playHit.body,
                        "Cache-Control: private, max-age=30\r\nX-SuperBox-Cache: HIT\r\n");
                return;
            }
            byte[] body = httpGetJsonBytes(API_BASE + "/subject/play?" + playQuery, ref, 22000);
            if (!isPlayable(body)) {
                String altSe = ("0".equals(se) && "0".equals(ep)) ? "1" : "0";
                String altEp = ("0".equals(se) && "0".equals(ep)) ? "1" : "0";
                if (("0".equals(se) && "0".equals(ep)) || ("1".equals(se) && "1".equals(ep))) {
                    String altQuery = buildPairQuery("subjectId", sid, "detailPath", dp, "se", altSe, "ep", altEp);
                    byte[] altBody = httpGetJsonBytes(API_BASE + "/subject/play?" + altQuery, ref, 22000);
                    if (altBody != null && isPlayable(altBody)) body = altBody;
                }
            }
            if (body == null || body.length == 0 || !isValidJson(body)) {
                sendJson(out, 502, "{\"code\":502,\"message\":\"stream unavailable\",\"data\":null}");
                return;
            }
            byte[] detForPlay = (!sid.isEmpty()) ? resolveDetailBytes(sid, dp, "0", titleHint) : null;
            body = enrichPlayPayload(body, detForPlay, sid, dp, se, ep);
            if (isPlayable(body)) {
                apiCachePut(playCacheKey, body);
            }
            send(out, 200, "application/json; charset=utf-8", body,
                    "Cache-Control: private, max-age=30\r\nX-SuperBox-Cache: MISS\r\n");
            return;
        } else if ("/api/rec".equals(path)) {
            upstreamPath = "/subject/detail-rec";
            keyQuery = buildPairQuery("subjectId", sid, "page", cleanParam(qs.get("page")),
                    "perPage", cleanParam(qs.get("perPage")));
        } else if ("/api/search".equals(path)) {
            upstreamPath = "/search";
            keyQuery = buildQuery(qs, "keyword", "page", "perPage");
        } else {
            sendJson(out, 404, "{\"code\":404,\"message\":\"unknown api route\"}");
            return;
        }

        String cacheKey = "api:" + path + "?" + keyQuery + "|" + ref;
        CacheEntry hit = apiCacheGet(cacheKey, API_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(cacheKey, API_CACHE_MS);
            if (disk != null && isValidApiSuccess(disk)) hit = new CacheEntry(disk, "application/json; charset=utf-8");
        }
        if (hit != null) {
            send(out, 200, "application/json; charset=utf-8", hit.body,
                    "Cache-Control: private, max-age=60\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }

        String url = API_BASE + upstreamPath + (keyQuery.isEmpty() ? "" : "?" + keyQuery);
        byte[] body = httpGetJsonBytes(url, ref, 22000);
        if (body == null || body.length == 0 || !isValidApiSuccess(body)) {
            byte[] stale = diskGet(cacheKey, Long.MAX_VALUE);
            if (stale != null && isValidApiSuccess(stale)) {
                send(out, 200, "application/json; charset=utf-8", stale,
                        "Cache-Control: private, max-age=60\r\nX-SuperBox-Cache: STALE\r\n");
                return;
            }
            sendJson(out, 502, "{\"code\":502,\"message\":\"catalogue unavailable\",\"data\":null}");
            return;
        }
        apiCachePut(cacheKey, body);
        send(out, 200, "application/json; charset=utf-8", body,
                "Cache-Control: private, max-age=60\r\nX-SuperBox-Cache: MISS\r\n");
    }

    private byte[] resolveDetailBytes(String sid, String dp, String se, String titleHint) {
        String keyQuery = buildPairQuery("subjectId", sid, "detailPath", dp, "se", se.isEmpty() ? "0" : se);
        String ref = detailUrl(dp);
        String cacheKey = "api:/api/detail?" + keyQuery + "|" + ref;
        CacheEntry hit = apiCacheGet(cacheKey, API_CACHE_MS);
        if (hit != null && hasDetailSubject(hit.body)) return hit.body;
        byte[] disk = diskGet(cacheKey, API_CACHE_MS);
        if (disk != null && hasDetailSubject(disk)) {
            apiCachePut(cacheKey, disk);
            return disk;
        }
        if (!sid.isEmpty()) {
            byte[] body = httpGetJsonBytes(API_BASE + "/detail?" + keyQuery, ref, 22000);
            if (hasDetailSubject(body)) {
                apiCachePut(cacheKey, body);
                return body;
            }
            if (!"1".equals(se)) {
                String altQuery = buildPairQuery("subjectId", sid, "detailPath", dp, "se", "1");
                byte[] altBody = httpGetJsonBytes(API_BASE + "/detail?" + altQuery, ref, 22000);
                if (hasDetailSubject(altBody)) {
                    apiCachePut(cacheKey, altBody);
                    return altBody;
                }
            }
        }
        if (!titleHint.isEmpty()) {
            try {
                byte[] searchRaw = httpGetJsonBytes(
                        API_BASE + "/search?keyword=" + enc(titleHint) + "&page=1&perPage=10",
                        SITE + "/", 18000);
                if (searchRaw != null) {
                    JSONObject sr = new JSONObject(new String(searchRaw, "UTF-8"));
                    JSONObject sd = sr.optJSONObject("data");
                    JSONArray items = sd == null ? null : sd.optJSONArray("items");
                    if (items == null && sd != null) items = sd.optJSONArray("subjectList");
                    if (items != null && items.length() > 0) {
                        JSONObject pick = null;
                        for (int i = 0; i < items.length(); i++) {
                            JSONObject cand = items.optJSONObject(i);
                            if (cand == null) continue;
                            if (!sid.isEmpty() && sid.equals(cand.optString("subjectId"))) { pick = cand; break; }
                            if (pick == null && !cand.optString("subjectId").isEmpty()) pick = cand;
                        }
                        if (pick != null) {
                            String rSid = pick.optString("subjectId", sid);
                            String rDp = cleanParam(pick.optString("detailPath", dp));
                            String rq = buildPairQuery("subjectId", rSid, "detailPath", rDp, "se", "0");
                            byte[] recovered = httpGetJsonBytes(API_BASE + "/detail?" + rq, detailUrl(rDp), 22000);
                            if (hasDetailSubject(recovered)) {
                                apiCachePut(cacheKey, recovered);
                                return recovered;
                            }
                        }
                    }
                }
            } catch (Exception ignored) {}
        }
        byte[] stale = diskGet(cacheKey, Long.MAX_VALUE);
        return hasDetailSubject(stale) ? stale : null;
    }

    private String resolveDetailPath(String sid, String titleHint) {
        byte[] det = resolveDetailBytes(sid, "", "0", titleHint);
        if (det == null) return "";
        try {
            JSONObject root = new JSONObject(new String(det, "UTF-8"));
            JSONObject data = root.optJSONObject("data");
            JSONObject sub = data == null ? null : data.optJSONObject("subject");
            return sub == null ? "" : cleanParam(sub.optString("detailPath", ""));
        } catch (Exception e) {
            return "";
        }
    }

    private static byte[] enrichDetailPayload(byte[] raw) {
        try {
            JSONObject root = new JSONObject(new String(raw, "UTF-8"));
            JSONObject data = root.optJSONObject("data");
            if (data == null) return raw;
            JSONObject sub = data.optJSONObject("subject");
            if (sub == null) return raw;
            JSONArray staff = sub.optJSONArray("staffList");
            if ((staff == null || staff.length() == 0) && data.optJSONArray("stars") != null) {
                sub.put("staffList", data.optJSONArray("stars"));
            }
            return root.toString().getBytes("UTF-8");
        } catch (Exception e) {
            return raw;
        }
    }

    private static byte[] buildEpisodesPayload(byte[] detailRaw, String sid, String dp) {
        try {
            JSONObject root = new JSONObject(new String(detailRaw, "UTF-8"));
            JSONObject data = root.optJSONObject("data");
            JSONObject sub = data == null ? new JSONObject() : data.optJSONObject("subject");
            JSONObject res = data == null ? new JSONObject() : data.optJSONObject("resource");
            JSONArray rawSeasons = res == null ? new JSONArray() : res.optJSONArray("seasons");
            if (rawSeasons == null) rawSeasons = new JSONArray();
            JSONArray normSeasons = new JSONArray();
            int totalEps = 0;
            for (int i = 0; i < rawSeasons.length(); i++) {
                JSONObject sn = rawSeasons.optJSONObject(i);
                if (sn == null) continue;
                int se = sn.optInt("se", 0);
                int maxEp = Math.min(2000, Math.max(0, sn.optInt("maxEp", 0)));
                if (maxEp <= 0) continue;
                JSONArray eps = new JSONArray();
                for (int e = 1; e <= maxEp; e++) eps.put(e);
                JSONObject ns = new JSONObject();
                ns.put("se", se);
                ns.put("maxEp", maxEp);
                ns.put("episodes", eps);
                normSeasons.put(ns);
                totalEps += maxEp;
            }
            int st = sub == null ? 0 : sub.optInt("subjectType", 0);
            boolean isSeries = st != 1 && (st == 2 || st == 3 || st == 7
                    || normSeasons.length() > 1
                    || (normSeasons.length() == 1 && normSeasons.optJSONObject(0).optInt("maxEp", 0) > 1));
            JSONObject out = new JSONObject();
            out.put("code", 0);
            out.put("ok", true);
            out.put("subjectId", sub != null && !sub.optString("subjectId").isEmpty() ? sub.optString("subjectId") : sid);
            out.put("detailPath", sub != null && !sub.optString("detailPath").isEmpty() ? sub.optString("detailPath") : dp);
            out.put("title", sub != null ? sub.optString("title", "") : "");
            out.put("isSeries", isSeries);
            out.put("totalEpisodes", totalEps);
            out.put("seasons", normSeasons);
            out.put("data", data);
            return out.toString().getBytes("UTF-8");
        } catch (Exception e) {
            return detailRaw;
        }
    }

    private static byte[] enrichPlayPayload(byte[] playRaw, byte[] detailRaw, String sid, String dp, String se, String ep) {
        try {
            JSONObject root = new JSONObject(new String(playRaw, "UTF-8"));
            JSONObject d = root.optJSONObject("data");
            if (d == null) return playRaw;
            JSONObject sub = null;
            if (detailRaw != null) {
                try {
                    JSONObject dr = new JSONObject(new String(detailRaw, "UTF-8"));
                    JSONObject dd = dr.optJSONObject("data");
                    if (dd != null) sub = dd.optJSONObject("subject");
                } catch (Exception ignored) {}
            }
            JSONArray qualities = new JSONArray();
            collectQualities(d.optJSONArray("streams"), "MP4", d.optDouble("videoDuration", 0), qualities);
            collectQualities(d.optJSONArray("hls"), "HLS", d.optDouble("videoDuration", 0), qualities);
            collectQualities(d.optJSONArray("dash"), "DASH", d.optDouble("videoDuration", 0), qualities);
            JSONObject sb = new JSONObject();
            sb.put("subjectId", sid);
            sb.put("detailPath", dp);
            sb.put("title", sub != null ? sub.optString("title", "") : "");
            sb.put("se", parseLong(se, 0));
            sb.put("ep", parseLong(ep, 0));
            sb.put("playable", qualities.length() > 0);
            sb.put("qualities", qualities);
            root.put("sb", sb);
            return root.toString().getBytes("UTF-8");
        } catch (Exception e) {
            return playRaw;
        }
    }

    private static void collectQualities(JSONArray arr, String fallbackFormat, double fallbackDur, JSONArray out) {
        if (arr == null) return;
        for (int i = 0; i < arr.length(); i++) {
            Object o = arr.opt(i);
            try {
                if (o instanceof String) {
                    String u = (String) o;
                    if (u.isEmpty()) continue;
                    JSONObject q = new JSONObject();
                    q.put("id", u);
                    q.put("url", u);
                    q.put("height", 0);
                    q.put("format", u.toLowerCase(Locale.US).contains(".m3u8") ? "HLS" : fallbackFormat);
                    q.put("size", 0);
                    q.put("duration", fallbackDur);
                    out.put(q);
                } else if (o instanceof JSONObject) {
                    JSONObject x = (JSONObject) o;
                    String u = x.optString("url", "");
                    if (u.isEmpty() || x.optBoolean("vipLocked", false)) continue;
                    String f = x.optString("format", fallbackFormat);
                    if (f.isEmpty()) f = u.toLowerCase(Locale.US).contains(".m3u8") ? "HLS" : fallbackFormat;
                    String rawRes = String.valueOf(x.opt("resolutions"));
                    if (rawRes == null || "null".equals(rawRes) || rawRes.isEmpty()) {
                        rawRes = String.valueOf(x.opt("resolution"));
                    }
                    int h = 0;
                    try { h = Integer.parseInt(rawRes.split(",")[0].replaceAll("[^0-9]", "")); } catch (Exception ignored) {}
                    JSONObject q = new JSONObject();
                    q.put("id", !x.optString("id").isEmpty() ? x.optString("id") : (!x.optString("streamId").isEmpty() ? x.optString("streamId") : u));
                    q.put("url", u);
                    q.put("height", h);
                    q.put("format", f.toUpperCase(Locale.US));
                    q.put("size", x.optLong("size", 0));
                    q.put("duration", x.optDouble("duration", fallbackDur));
                    q.put("codec", x.optString("codecName", ""));
                    out.put(q);
                }
            } catch (Exception ignored) {}
        }
    }

    private String buildPairQuery(String... kv) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i + 1 < kv.length; i += 2) {
            String k = kv[i];
            String v = kv[i + 1];
            if (k == null || v == null || v.isEmpty()) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(enc(k)).append('=').append(enc(v));
        }
        return sb.toString();
    }

    private String buildQuery(Map<String, String> qs, String... keys) {
        StringBuilder sb = new StringBuilder();
        for (String k : keys) {
            String v = cleanParam(qs.get(k));
            if (v.isEmpty()) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(enc(k)).append('=').append(enc(v));
        }
        return sb.toString();
    }

    private static String detailUrl(String detailPath) {
        String dp = cleanParam(detailPath).replaceAll("^/+", "");
        return dp.isEmpty() ? (SITE + "/") : (SITE + "/movies/" + dp);
    }

    private static boolean isValidJson(byte[] body) {
        if (body == null || body.length < 2) return false;
        try {
            String s = new String(body, "UTF-8").trim();
            if (s.startsWith("{")) { new JSONObject(s); return true; }
            if (s.startsWith("[")) { new JSONArray(s); return true; }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isValidApiSuccess(byte[] body) {
        if (!isValidJson(body)) return false;
        try {
            JSONObject root = new JSONObject(new String(body, "UTF-8"));
            return root.opt("data") != null && root.opt("data") != JSONObject.NULL;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean hasDetailSubject(byte[] body) {
        if (!isValidJson(body)) return false;
        try {
            JSONObject root = new JSONObject(new String(body, "UTF-8"));
            JSONObject data = root.optJSONObject("data");
            return data != null && data.optJSONObject("subject") != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isPlayable(byte[] body) {
        if (body == null || body.length == 0) return false;
        try {
            JSONObject root = new JSONObject(new String(body, "UTF-8"));
            JSONObject data = root.optJSONObject("data");
            if (data == null) return false;
            return hasPlayableUrl(data.optJSONArray("streams"))
                    || hasPlayableUrl(data.optJSONArray("hls"))
                    || hasPlayableUrl(data.optJSONArray("dash"));
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean hasPlayableUrl(JSONArray arr) {
        if (arr == null) return false;
        for (int i = 0; i < arr.length(); i++) {
            Object o = arr.opt(i);
            if (o instanceof String) {
                if (!((String) o).isEmpty()) return true;
            } else if (o instanceof JSONObject) {
                JSONObject x = (JSONObject) o;
                if (!x.optString("url").isEmpty() && !x.optBoolean("vipLocked", false)) {
                    return true;
                }
            }
        }
        return false;
    }

    private byte[] httpGetJsonBytes(String url, String ref, int timeoutMs) {
        return httpGetWithFallback(url, ref, timeoutMs, true);
    }

    private byte[] httpGetBytes(String url, String ref, int timeoutMs) {
        return httpGetWithFallback(url, ref, timeoutMs, false);
    }

    private byte[] httpGetWithFallback(String url, String ref, int timeoutMs, boolean requireJson) {
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            Proxy px = chain.get(ri);
            int maxAttempts = px == Proxy.NO_PROXY ? 2 : 1;
            for (int attempt = 0; attempt < maxAttempts; attempt++) {
                HttpURLConnection c = null;
                try {
                    int connectMs = px == Proxy.NO_PROXY ? 10000 : 12000;
                    boolean useDoh = (px == Proxy.NO_PROXY && attempt == 1);
                    c = useDoh
                            ? openWithDoh(url, ref, null, connectMs, timeoutMs)
                            : openWithRedirects(url, ref, null, px, connectMs, timeoutMs);
                    if (c == null) continue;
                    int code = c.getResponseCode();
                    InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                    if (is == null) continue;
                    byte[] body = readHttpBody(c, is, 12 * 1024 * 1024);
                    if (code >= 200 && code < 300 && body.length > 0) {
                        if (!requireJson || isValidJson(body)) return body;
                        Log.w(TAG, "non-json 2xx from " + (px == Proxy.NO_PROXY ? "direct" : "proxy") + " " + url);
                        break;
                    }
                    Log.w(TAG, "HTTP " + code + " via " + (px == Proxy.NO_PROXY ? "direct" : "proxy") + " " + url);
                    if (code >= 400 && code < 500 && code != 403 && code != 407 && code != 408 && code != 429) {
                        break;
                    }
                } catch (IOException e) {
                    Log.w(TAG, "api " + (px == Proxy.NO_PROXY ? "direct" : "proxy") + " " + url + ": " + e.getMessage());
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        }
        return null;
    }

    // ------------------------------------------------------------- images

    private void handleImage(OutputStream out, String url, String refHint) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 404, "text/plain", bytes("missing image"), null);
            return;
        }
        String key = "img:" + url;
        CacheEntry hit = apiCacheGet(key, IMAGE_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(key, IMAGE_CACHE_MS);
            if (disk != null) hit = new CacheEntry(disk, sniffImageType(disk));
        }
        if (hit != null) {
            send(out, 200, hit.type, hit.body,
                    "Cache-Control: public, max-age=604800, immutable\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }
        /* nhentai rotates thumbnails/pages across t1-t7 and i1-i7 and may
           serve .webp, .jpg or .png for one gallery. Walk the mirrors before
           giving up, bounded by a single image deadline. */
        java.util.List<String> candidates = imageVariants(url);
        long imgDeadline = System.currentTimeMillis() + 16000;
        for (int ci = 0; ci < candidates.size(); ci++) {
            if (ci > 0 && System.currentTimeMillis() > imgDeadline) break;
            String cand = candidates.get(ci);
            String referer = (refHint != null && refHint.startsWith("http")) ? refHint : imageReferer(cand);
            String[] refs = referer == null ? new String[]{null, SITE + "/"} : new String[]{referer, null, SITE + "/"};
            for (String ref : refs) {
                HttpURLConnection c = null;
                try {
                    c = openImage(cand, ref);
                    int code = c.getResponseCode();
                    /* 404/410 never becomes a valid image with another referer,
                       but the weserv tier below CAN still rescue it (the CDN may
                       only block this IP/UA), so do not break out of the chain. */
                    if (code < 200 || code >= 300) continue;
                    byte[] body = readAll(c.getInputStream(), 8 * 1024 * 1024);
                    if (body.length == 0) continue;
                    String type = c.getContentType();
                    boolean trusted = type != null && type.startsWith("image/");
                    if (!trusted) {
                        type = sniffImageType(body);
                        trusted = isImageBytes(body);
                    }
                    if (!trusted) continue;
                    apiCachePut(key, body, type);
                    send(out, 200, type, body,
                            "Cache-Control: public, max-age=604800, immutable\r\nX-SuperBox-Cache: MISS\r\n");
                    return;
                } catch (Exception e) {
                    // try the next referer / mirror
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        }
        /* Final tier: images.weserv.nl re-fetches the image server-side, which
           rescues hosts that reject the device's IP or serve a hotlink wall.
           The result is cached exactly like a direct hit. */
        if (url.indexOf("images.weserv.nl") < 0) {
            HttpURLConnection wc = null;
            try {
                String w = "https://images.weserv.nl/?url=" + URLEncoder.encode(
                        url.replaceFirst("^https?://", ""), "UTF-8");
                wc = openImage(w, null);
                int code = wc.getResponseCode();
                if (code >= 200 && code < 300) {
                    byte[] body = readAll(wc.getInputStream(), 8 * 1024 * 1024);
                    if (body.length > 0 && isImageBytes(body)) {
                        String type = wc.getContentType();
                        if (type == null || !type.startsWith("image/")) type = sniffImageType(body);
                        apiCachePut(key, body, type);
                        send(out, 200, type, body,
                                "Cache-Control: public, max-age=604800, immutable\r\n"
                                        + "X-SuperBox-Cache: MISS\r\nX-SuperBox-Tier: weserv\r\n");
                        return;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (wc != null) wc.disconnect();
            }
        }
        send(out, 404, "text/plain", bytes("image unavailable"), null);
    }

    /* Real image magic beats a lying content type: hotlink walls and error
       pages used to be cached as JPEG and then shown as permanent blanks. */
    private static boolean isImageBytes(byte[] b) {
        if (b == null || b.length < 4) return false;
        int b0 = b[0] & 0xff;
        if (b0 == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return true;
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return true;
        if (b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F') return true;
        if (b0 == 0xff && (b[1] & 0xff) == 0xd8) return true;
        if (b[0] == 'B' && b[1] == 'M') return true;
        if (b[0] == '<') {
            /* Real SVG only. Anti-bot challenge pages also start with '<'
               and must never be cached/served as an image. */
            String head = new String(b, 0, Math.min(b.length, 512),
                    java.nio.charset.StandardCharsets.UTF_8).toLowerCase();
            return head.contains("<svg") || head.contains("<?xml");
        }
        return false;
    }

    private static String normalizeUrl(String url) {
        if (url == null) return null;
        String u = url.trim().replace("&amp;", "&");
        if (u.startsWith("//")) u = "https:" + u;
        if (u.startsWith("http%3A")) {
            try { u = URLDecoder.decode(u, "UTF-8"); } catch (Exception ignored) {}
        }
        return u;
    }

    private static java.util.List<String> imageVariants(String raw) {
        java.util.ArrayList<String> out = new java.util.ArrayList<>();
        out.add(raw);
        try {
            URL u = new URL(raw);
            String host = u.getHost().toLowerCase(Locale.US);
            java.util.regex.Matcher m = Pattern.compile("^([ti])(\\d?)\\.nhentai\\.net$").matcher(host);
            if (!m.matches()) return out;
            String base = m.group(1);
            String path = u.getPath();
            String ext = "";
            String stem = path;
            int dot = path.lastIndexOf('.');
            if (dot > path.lastIndexOf('/')) {
                ext = path.substring(dot).toLowerCase(Locale.US);
                stem = path.substring(0, dot);
            }
            for (int i = 1; i <= 7; i++) {
                String v = "https://" + base + i + ".nhentai.net" + path;
                if (!out.contains(v)) out.add(v);
            }
            String[] exts = {".webp", ".jpg", ".png"};
            for (String e : exts) {
                if (e.equals(ext)) continue;
                for (int i = 0; i <= 2; i++) {
                    String h = i == 0 ? "https://" + base + ".nhentai.net"
                            : "https://" + base + i + ".nhentai.net";
                    String v = h + stem + e;
                    if (!out.contains(v)) out.add(v);
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    private static String imageReferer(String url) {
        String host = hostOf(url);
        if (host == null) return null;
        if (host.contains("tmdb") || host.contains("themoviedb")) return "https://www.themoviedb.org/";
        if (host.contains("archive.org")) return "https://archive.org/";
        if (host.contains("ytimg") || host.contains("youtube") || host.contains("ggpht")) return "https://www.youtube.com/";
        if (host.contains("iptv-org")) return "https://iptv-org.github.io/";
        if (host.contains("aoneroom") || host.contains("moviebox")) return SITE + "/";
        if (host.contains("anilist")) return "https://anilist.co/";
        if (host.contains("wikipedia") || host.contains("wikimedia")) return "https://en.wikipedia.org/";
        if (host.contains("mangadex")) return "https://mangadex.org/";
        if (host.contains("pstatic") || host.contains("webtoons") || host.contains("naver")) return "https://www.webtoons.com/";
        if (host.contains("asura")) return "https://asurascans.com/";
        if (host.contains("flamecomics")) return "https://flamecomics.xyz/";
        if (host.contains("vortexscans")) return "https://vortexscans.org/";
        if (host.contains("hivetoon")) return "https://hivetoons.org/";
        if (host.contains("comix")) return "https://comix.to/";
        if (host.contains("manhuaus")) return "https://manhuaus.club/";
        if (host.contains("nelomanga")) return "https://www.nelomanga.net/";
        if (host.contains("tappytoon")) return "https://www.tappytoon.com/";
        if (host.contains("tapas")) return "https://tapas.io/";
        if (host.contains("allmanga") || host.contains("allanime")) return "https://allmanga.to/";
        if (host.contains("mangafire")) return "https://mangafire.to/";
        if (host.contains("toonsutra")) return "https://www.toonsutra.com/";
        if (host.contains("nhentai")) return "https://nhentai.net/";
        if (host.contains("hentai1") || host.contains("hentai20")) return "https://hentai20.io/";
        return originOf(url);
    }

    private static String hostOf(String url) {
        try { return new URL(url).getHost().toLowerCase(Locale.US); } catch (Exception e) { return null; }
    }

    private static String originOf(String url) {
        try {
            URL u = new URL(url);
            return u.getProtocol() + "://" + u.getHost() + "/";
        } catch (Exception e) {
            return null;
        }
    }

    private static String sniffImageType(byte[] b) {
        if (b == null || b.length < 12) return "image/jpeg";
        if ((b[0] & 0xff) == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        if (b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F'
                && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        if (b[0] == '<') {
            String head = new String(b, 0, Math.min(b.length, 512),
                    java.nio.charset.StandardCharsets.UTF_8).toLowerCase();
            if (head.contains("<svg") || head.contains("<?xml")) return "image/svg+xml";
        }
        return "image/jpeg";
    }

    private HttpURLConnection openImage(String url, String ref) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection(routeFor(url));
        c.setConnectTimeout(9000);
        c.setReadTimeout(18000);
        c.setInstanceFollowRedirects(true);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");
        c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
        c.setRequestProperty("Accept-Encoding", "identity");
        c.setRequestProperty("Connection", "close");
        if (ref != null && !ref.isEmpty()) c.setRequestProperty("Referer", ref);
        String h = hostOf(url);
        if (h != null && (h.contains("aoneroom") || h.contains("moviebox"))) {
            c.setRequestProperty("Origin", SITE);
            c.setRequestProperty("X-Client-Info", "{\"timezone\":\"Asia/Calcutta\"}");
            c.setRequestProperty("X-Request-Lang", "en");
            c.setRequestProperty("X-Client-Token", mbToken());
        }
        return c;
    }

    // ------------------------------------------------------------- web proxy

    /* Generic read-only proxy for the Vault scrapers. Returns the
       upstream body with its content type so JSON APIs and HTML pages both
       arrive intact; the WebView cannot read most of these hosts directly
       because of CORS/Cloudflare. */
    private void handlePage(OutputStream out, String url, String ref) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 400, "text/plain", bytes("missing url"), null);
            return;
        }
        String key = "page:" + url + "|" + (ref == null ? "" : ref);
        CacheEntry hit = apiCacheGet(key, PAGE_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(key, PAGE_CACHE_MS);
            if (disk != null) hit = new CacheEntry(disk, "text/plain; charset=utf-8");
        }
        if (hit != null) {
            send(out, 200, hit.type, hit.body, "Cache-Control: private, max-age=120\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }
        List<Proxy> chain = buildRouteChain(url);
        int lastCode = 502;
        String lastErr = "unavailable";
        for (int ri = 0; ri < chain.size(); ri++) {
            Proxy px = chain.get(ri);
            HttpURLConnection c = null;
            try {
                c = openWithRedirects(url, ref, null, px, px == Proxy.NO_PROXY ? 10000 : 12000, 22000);
                int code = c.getResponseCode();
                lastCode = code;
                InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                byte[] body = is == null ? new byte[0] : readHttpBody(c, is, 12 * 1024 * 1024);
                String type = c.getContentType();
                if (code >= 200 && code < 300) {
                    if (type == null) type = "text/html; charset=utf-8";
                    if (body.length < 8 * 1024 * 1024) apiCachePut(key, body, type);
                    send(out, 200, type, body, "Cache-Control: private, max-age=120\r\nX-SuperBox-Cache: MISS\r\n");
                    return;
                }
                lastErr = "HTTP " + code;
                if (code >= 400 && code < 500 && code != 403 && code != 407 && code != 408 && code != 429) break;
            } catch (Exception e) {
                lastErr = String.valueOf(e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }
        Log.w(TAG, "page " + url + ": " + lastErr);
        send(out, lastCode >= 400 ? lastCode : 502, "text/plain", bytes("PROXY_ERROR " + lastErr), null);
    }

    /* Non-blocking TMDB key-injecting proxy: /tmdb/3/<path>?<query>.
       Uses short connect/read timeouts across active Shield + direct fallback,
       stale disk cache fallback, and clean empty fallback payloads so TMDB
       failures never stall Android page loads or search. */
    private void handleTmdb(OutputStream out, String path, String query) throws IOException {
        String rest = path.substring("/tmdb/3/".length());
        StringBuilder u = new StringBuilder("https://api.themoviedb.org/3/").append(rest);
        u.append('?');
        if (query != null && !query.isEmpty()) u.append(query).append('&');
        u.append("api_key=").append(TMDB_KEY).append("&language=en-US");
        String key = "tmdb:" + rest + "|" + (query == null ? "" : query);
        CacheEntry hit = apiCacheGet(key, TMDB_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(key, TMDB_CACHE_MS);
            if (disk != null && isValidJson(disk)) hit = new CacheEntry(disk, "application/json; charset=utf-8");
        }
        if (hit != null) {
            send(out, 200, "application/json; charset=utf-8", hit.body,
                    "Cache-Control: private, max-age=3600\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }
        List<Proxy> chain = buildRouteChain(u.toString());
        for (int ri = 0; ri < chain.size() + 1; ri++) {
            boolean useDoh = (ri == chain.size());
            Proxy px = useDoh ? Proxy.NO_PROXY : chain.get(ri);
            HttpURLConnection c = null;
            try {
                c = useDoh
                        ? openWithDoh(u.toString(), "https://www.themoviedb.org/", null, 6000, 8000)
                        : openWithRedirects(u.toString(), "https://www.themoviedb.org/", null, px,
                                px == Proxy.NO_PROXY ? 5500 : 4500, px == Proxy.NO_PROXY ? 8000 : 6000);
                if (c == null) continue;
                int code = c.getResponseCode();
                InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                byte[] body = is == null ? new byte[0] : readHttpBody(c, is, 12 * 1024 * 1024);
                if (code >= 200 && code < 300 && body.length > 0 && isValidJson(body)) {
                    apiCachePut(key, body, "application/json; charset=utf-8");
                    send(out, 200, "application/json; charset=utf-8", body,
                            "Cache-Control: private, max-age=3600\r\nX-SuperBox-Cache: MISS\r\n");
                    return;
                }
                if (code >= 400 && code < 500 && code != 403 && code != 429) break;
            } catch (Exception ignored) {
            } finally {
                if (c != null) c.disconnect();
            }
        }
        byte[] stale = diskGet(key, Long.MAX_VALUE);
        if (stale != null && stale.length > 0 && isValidJson(stale)) {
            send(out, 200, "application/json; charset=utf-8", stale,
                    "Cache-Control: private, max-age=300\r\nX-SuperBox-Cache: STALE\r\n");
            return;
        }
        String fb = rest.contains("/season/")
                ? "{\"episodes\":[],\"fallback\":true}"
                : "{\"page\":1,\"total_pages\":1,\"total_results\":0,\"results\":[],\"seasons\":[],\"fallback\":true}";
        send(out, 200, "application/json; charset=utf-8", bytes(fb),
                "Cache-Control: no-store\r\nX-TMDB-Fallback: 1\r\n");
    }

    /* Generic one-hop (plus one iframe) stream sniffer used by the custom
       library player. It only ever returns a real media URL or an embed page;
       the caller falls back to the in-app web player when nothing is found. */
    private void handleExtract(OutputStream out, String url, String title) throws IOException {
        JSONObject res = new JSONObject();
        try {
            res.put("ok", false);
            if (url == null || url.isEmpty() || !isSafeUrl(url)) {
                sendJson(out, 200, res.toString());
                return;
            }
            JSONObject hit = sniff(url, null, 0);
            if (hit != null) {
                sendJson(out, 200, hit.toString());
                return;
            }
            sendJson(out, 200, res.toString());
        } catch (Exception e) {
            sendJson(out, 200, "{\"ok\":false}");
        }
    }

    private JSONObject sniff(String url, String ref, int depth) {
        if (depth > 2 || !isSafeUrl(url)) return null;
        String html = null;
        String type = null;
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            Proxy px = chain.get(ri);
            HttpURLConnection c = null;
            try {
                c = openWithRedirects(url, ref, null, px, 10000, 18000);
                int code = c.getResponseCode();
                if (code < 200 || code >= 400) continue;
                InputStream is = c.getInputStream();
                byte[] body = readHttpBody(c, is, 10 * 1024 * 1024);
                type = c.getContentType();
                html = new String(body, "UTF-8");
                if (!html.isEmpty()) break;
            } catch (Exception e) {
                html = null;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        if (html == null || html.isEmpty()) return null;
        if (type != null && type.contains("json")) {
            String low = html.trim();
            if (low.startsWith("{")) {
                // JSON manifests sometimes carry a single obvious media URL.
                String m = firstMedia(html);
                if (m != null) return mediaJson(m, url);
            }
            return null;
        }
        String norm = html.replace("\\/", "/").replace("\\u0026", "&").replace("&amp;", "&");
        String media = firstMedia(norm);
        if (media != null) return mediaJson(media, url);
        // Follow the first player iframe once or twice.
        java.util.regex.Matcher im = Pattern.compile(
                "<iframe[^>]+src=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE).matcher(norm);
        if (im.find()) {
            String src = im.group(1);
            try { src = new URL(new URL(url), src).toString(); } catch (Exception ignored) {}
            if (HTTP_RE.matcher(src).find()) {
                JSONObject sub = sniff(src, url, depth + 1);
                if (sub != null) return sub;
                JSONObject emb = new JSONObject();
                try {
                    emb.put("ok", true);
                    emb.put("type", "embed");
                    emb.put("embed", src);
                    emb.put("ref", url);
                } catch (Exception ignored) {}
                return emb;
            }
        }
        return null;
    }

    private static String firstMedia(String s) {
        /* KVS tubes sign each twin as "..._720p.mp4/?v-acctoken=..." - the
           slash before the query must stay inside the match or the player
           receives an unsigned URL and every request answers 403. */
        /* Some CDNs embed the extension inside a longer path: Hentaicity
           serves ".../1080p,.mp4.urlset/master.m3u8?validfrom=...&hash=...".
           A plain lazy match stops at ".mp4" and drops the signed playlist
           path, so a terminal .mp4/.webm followed by a dot is not a match. */
        Pattern p = Pattern.compile(
                "https?://[^\\s\"'<>\\\\]+?\\.(?:(?:mp4|webm)(?!\\.)|m3u8)(?:/)?(?:\\?[^\\s\"'<>\\\\]*)?",
                Pattern.CASE_INSENSITIVE);
        java.util.regex.Matcher m = p.matcher(s);
        String best = null;
        int bestScore = -1;
        while (m.find()) {
            String u = m.group();
            String low = u.toLowerCase(Locale.US);
            if (low.contains("pixel") || low.contains("blank") || low.contains("spacer")) continue;
            /* KVS tubes (rule34video) advertise a silent, few-second
               "_preview.mp4" next to the real 360p/480p/720p twins. It must
               never become the episode. */
            if (PREVIEW_MEDIA.matcher(low).find()) continue;
            int score = 0;
            if (low.contains(".m3u8")) score += 20;
            if (low.contains("master")) score += 6;
            /* Highest advertised resolution wins; KVS order is worst-first. */
            if (low.contains("1080")) score += 10;
            else if (low.contains("720")) score += 9;
            else if (low.contains("480")) score += 3;
            else if (low.contains("360")) score += 1;
            if (u.length() > 30) score += 1;
            if (score > bestScore) { bestScore = score; best = u; }
        }
        return best;
    }

    private static final Pattern PREVIEW_MEDIA =
            Pattern.compile("(?:^|[/_.-])preview(?:[/_.-]|\\.(?:mp4|webm|m3u8))", Pattern.CASE_INSENSITIVE);

    private static JSONObject mediaJson(String media, String page) {
        JSONObject r = new JSONObject();
        try {
            String low = media.toLowerCase(Locale.US);
            /* Hentaicity serves its master playlist from hls.hentaicity.com
               under /_hls/... with a cosmetic ".mp4" tail; the body is an
               Apple HLS manifest, so the player must load it through hls.js. */
            boolean hls = low.contains(".m3u8") || low.contains("/_hls/");
            r.put("ok", true);
            r.put("type", hls ? "hls" : "direct");
            r.put("file", media);
            r.put("play", media);
            r.put("ref", page);
        } catch (Exception ignored) {}
        return r;
    }

    private static final Pattern HTTP_RE = Pattern.compile("^https?://", Pattern.CASE_INSENSITIVE);

    private HttpURLConnection openWeb(String url, String ref) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection(routeFor(url));
        c.setConnectTimeout(12000);
        c.setReadTimeout(25000);
        c.setInstanceFollowRedirects(true);
        c.setUseCaches(false);
        /* MangaDex's API rejects a browser UA with a bot-challenge redirect.
           The mobile reader sends an honest client id there so chapters and
           covers resolve; every other host keeps the browser UA. */
        boolean mangadexApi = "api.mangadex.org".equals(hostOf(url));
        c.setRequestProperty("User-Agent", mangadexApi
                ? "SuperBox/1.3 (+https://github.com/mohdziauddin2006-cloud/superbox)" : UA);
        c.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8");
        c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
        c.setRequestProperty("Accept-Encoding", "identity");
        c.setRequestProperty("Connection", "close");
        if (ref != null && !ref.isEmpty()) c.setRequestProperty("Referer", ref);
        return c;
    }



    private void handleStream(OutputStream out, Map<String, String> headers,
                              String url, String ref) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 400, "text/plain", bytes("missing url"), null);
            return;
        }
        long streamStarted = System.currentTimeMillis();
        String referer = ref == null || ref.isEmpty() ? null : ref;
        Meta meta = getMeta(url, referer);
        if (meta.total <= 0) {
            passthrough(out, url, referer, headers.get("range"));
            return;
        }

        long total = meta.total;
        long start = 0;
        long end = total - 1;
        String range = headers.get("range");
        boolean ranged = false;
        if (range != null && range.toLowerCase(Locale.US).startsWith("bytes=")) {
            String spec = range.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                try {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (a.isEmpty()) {
                        long suffix = Long.parseLong(b);
                        start = Math.max(0, total - suffix);
                        end = total - 1;
                    } else {
                        start = Long.parseLong(a);
                        if (!b.isEmpty()) end = Long.parseLong(b);
                    }
                    ranged = true;
                } catch (NumberFormatException ignored) {
                }
            }
        }
        if (!ranged) {
            passthrough(out, url, referer, range);
            return;
        }
        if (start < 0) start = 0;
        if (start >= total) {
            send(out, 416, "text/plain", bytes("range out of bounds"),
                    "Content-Range: bytes */" + total + "\r\n");
            return;
        }
        if (end >= total) end = total - 1;
        if (end < start) end = start;
        /* Startup latency is dominated by the first window: the CDN serves
           roughly 1 MB/s, so a 12 MB first read keeps the spinner up for ~12s
           before the decoder can even open the moov atom. Small first window,
           larger follow-up windows (Chromium requests the next range as soon
           as it needs it). */
        long window = start == 0 ? 2L * 1024L * 1024L : WINDOW;
        if (end - start + 1 > window) {
            end = Math.min(total - 1, start + window - 1);
        }
        long len = end - start + 1;
        Log.i(TAG, "stream " + start + "-" + end + "/" + total + " (" + (len / 1024) + "KB) after "
                + (System.currentTimeMillis() - streamStarted) + "ms meta");

        String contentType = meta.type == null ? "video/mp4" : meta.type;
        StringBuilder h = new StringBuilder();
        h.append("Content-Range: bytes ").append(start).append('-').append(end)
                .append('/').append(total).append("\r\n");
        h.append("Accept-Ranges: bytes\r\n");
        h.append("Cache-Control: no-store\r\n");
        writeHeaders(out, 206, contentType, len, h.toString());

        ExecutorService pool = Executors.newFixedThreadPool(Math.min(PARALLEL,
                (int) Math.max(1, (len + CHUNK - 1) / CHUNK)));
        List<Future<byte[]>> futures = new ArrayList<>();
        try {
            for (long s = start; s <= end; s += CHUNK) {
                final long a = s;
                final long b = Math.min(end, s + CHUNK - 1);
                final String u = url;
                final String r = referer;
                futures.add(pool.submit(new Callable<byte[]>() {
                    @Override public byte[] call() throws Exception {
                        String ck = u + "|" + a + "-" + b;
                        byte[] cached = chunkGet(ck);
                        if (cached != null) return cached;
                        byte[] data = fetchRange(u, r, a, b);
                        if (data != null) chunkPut(ck, data);
                        return data;
                    }
                }));
            }
            for (Future<byte[]> f : futures) {
                byte[] data = f.get(90, TimeUnit.SECONDS);
                if (data == null || data.length == 0) throw new IOException("empty media chunk");
                out.write(data);
                out.flush();
            }
        } catch (Exception e) {
            Log.w(TAG, "stream aborted: " + e.getMessage());
        } finally {
            pool.shutdownNow();
            try { out.flush(); } catch (IOException ignored) {}
            Log.i(TAG, "stream window sent " + len + " bytes in "
                    + (System.currentTimeMillis() - streamStarted) + "ms");
        }
    }

    private void passthrough(OutputStream out, String url, String ref, String range) throws IOException {
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            HttpURLConnection c = null;
            try {
                c = openWithRedirects(url, ref, range, chain.get(ri), 10000, 45000);
                int code = c.getResponseCode();
                if (code < 200 || code >= 400) {
                    Log.w(TAG, "passthrough HTTP " + code + " route=" + routeName(url));
                    continue;
                }
                long len = parseLong(c.getHeaderField("Content-Length"), -1);
                String type = c.getContentType();
                if (type == null) type = "video/mp4";
                StringBuilder h = new StringBuilder();
                String cr = c.getHeaderField("Content-Range");
                if (cr != null) h.append("Content-Range: ").append(cr).append("\r\n");
                h.append("Accept-Ranges: bytes\r\nCache-Control: no-store\r\n");
                writeHeaders(out, code, type, len, h.toString());
                InputStream is = c.getInputStream();
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
                out.flush();
                return;
            } catch (IOException e) {
                if (ri + 1 >= chain.size()) throw e;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        send(out, 502, "text/plain", bytes("stream unavailable"), null);
    }

    private byte[] fetchRange(String url, String ref, long start, long end) throws IOException {
        int len = (int) (end - start + 1);
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            Proxy px = chain.get(ri);
            for (int attempt = 0; attempt < 2; attempt++) {
                HttpURLConnection c = null;
                try {
                    c = openWithRedirects(url, ref, "bytes=" + start + "-" + end, px, 10000, 45000);
                    int code = c.getResponseCode();
                    // A 200 here means the CDN ignored the Range header. Skipping
                    // the prefix would re-download the whole file for every chunk,
                    // so reject it and retry instead.
                    if (code != 206) {
                        throw new IOException("upstream range HTTP " + code);
                    }
                    InputStream is = c.getInputStream();
                    byte[] data = new byte[len];
                    int off = 0;
                    while (off < len) {
                        int n = is.read(data, off, len - off);
                        if (n < 0) break;
                        off += n;
                    }
                    if (off == len) return data;
                    throw new IOException("short range read " + off + "/" + len);
                } catch (IOException e) {
                    if (attempt == 1 && ri + 1 >= chain.size()) throw e;
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        }
        throw new IOException("range failed");
    }

    private Meta getMeta(String url, String ref) {
        synchronized (metaCache) {
            Meta m = metaCache.get(url);
            if (m != null) {
                long ttl = m.total > 0 ? 10 * 60 * 1000L : 20 * 1000L;
                if (System.currentTimeMillis() - m.at < ttl) return m;
            }
        }
        long total = -1;
        String type = "video/mp4";
        boolean ranges = false;
        // A HEAD is often blocked by the media CDN and costs a full timeout
        // before the real range probe. Learn the size from a 1-byte range.
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            HttpURLConnection c = null;
            try {
                c = openWithRedirects(url, ref, "bytes=0-1", chain.get(ri), 9000, 12000);
                int code = c.getResponseCode();
                if (code != 206 && code != 200) {
                    Log.w(TAG, "meta HTTP " + code + " route=" + routeName(url));
                }
                if (code == 206 || code == 200) {
                    String cr = c.getHeaderField("Content-Range");
                    if (cr != null) {
                        int slash = cr.lastIndexOf('/');
                        if (slash >= 0) total = parseLong(cr.substring(slash + 1), -1);
                    }
                    if (total <= 0 && code == 200) {
                        total = parseLong(c.getHeaderField("Content-Length"), -1);
                    }
                    String t = c.getContentType();
                    if (t != null) type = t;
                    ranges = code == 206 || "bytes".equalsIgnoreCase(c.getHeaderField("Accept-Ranges"));
                    try { c.getInputStream().read(); } catch (Exception ignored) {}
                    if (total > 0 || code == 206) break;
                }
            } catch (Exception e) {
                Log.w(TAG, "meta " + routeName(url) + ": " + e);
            } finally {
                if (c != null) c.disconnect();
            }
        }
        Meta m = new Meta(total, type, ranges);
        synchronized (metaCache) {
            metaCache.put(url, m);
            while (metaCache.size() > META_CACHE_MAX) {
                java.util.Iterator<String> it = metaCache.keySet().iterator();
                if (!it.hasNext()) break;
                it.next();
                it.remove();
            }
        }
        return m;
    }

    // ----------------------------------------------------------------- HLS

    private void handleHls(OutputStream out, String url, String ref) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 400, "text/plain", bytes("missing playlist"), null);
            return;
        }
        String referer = ref == null || ref.isEmpty() ? null : ref;
        String key = "hls:" + url + "|" + referer;
        CacheEntry hit = apiCacheGet(key, HLS_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(key, HLS_CACHE_MS);
            if (disk != null) hit = new CacheEntry(disk, "application/vnd.apple.mpegurl; charset=utf-8");
        }
        if (hit != null) {
            send(out, 200, hit.type, hit.body, "Cache-Control: private, max-age=10\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }
        byte[] body = httpGetBytes(url, referer, 18000);
        if (body == null) {
            send(out, 502, "text/plain", bytes("playlist unavailable"), null);
            return;
        }
        String text = new String(body, "UTF-8").replace("\uFEFF", "");
        if (!text.trim().startsWith("#EXTM3U")) {
            send(out, 200, "application/octet-stream", body, "Cache-Control: no-store\r\n");
            return;
        }
        boolean master = text.contains("#EXT-X-STREAM-INF");
        StringBuilder sb = new StringBuilder();
        String[] lines = text.split("\\r?\\n", -1);
        for (String line : lines) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                sb.append(line).append('\n');
                continue;
            }
            if (trimmed.startsWith("#")) {
                if (trimmed.contains("URI=\"")) {
                    sb.append(rewriteUriAttributes(line, url, referer)).append('\n');
                } else {
                    sb.append(line).append('\n');
                }
            } else {
                String abs = resolve(url, trimmed);
                String proxied = localHls(master ? "/hls" : "/hlsseg", abs, referer);
                sb.append(proxied).append('\n');
            }
        }
        byte[] rewritten = sb.toString().getBytes("UTF-8");
        apiCachePut(key, rewritten, "application/vnd.apple.mpegurl; charset=utf-8");
        send(out, 200, "application/vnd.apple.mpegurl; charset=utf-8", rewritten,
                "Cache-Control: private, max-age=10\r\nX-SuperBox-Cache: MISS\r\n");
    }

    private void handleSegment(OutputStream out, Map<String, String> headers,
                               String url, String ref, String defaultType) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 400, "text/plain", bytes("missing segment"), null);
            return;
        }
        String referer = ref == null || ref.isEmpty() ? null : ref;
        List<Proxy> chain = buildRouteChain(url);
        for (int ri = 0; ri < chain.size(); ri++) {
            HttpURLConnection c = null;
            try {
                c = openWithRedirects(url, referer, headers.get("range"), chain.get(ri), 9000, 45000);
                int code = c.getResponseCode();
                if (code < 200 || code >= 400) continue;
                long len = parseLong(c.getHeaderField("Content-Length"), -1);
                String type = c.getContentType();
                if (type == null || type.contains("octet-stream")) type = defaultType == null ? "application/octet-stream" : defaultType;
                StringBuilder h = new StringBuilder();
                String cr = c.getHeaderField("Content-Range");
                if (cr != null) h.append("Content-Range: ").append(cr).append("\r\n");
                h.append("Accept-Ranges: bytes\r\nCache-Control: private, max-age=60\r\n");
                writeHeaders(out, code, type, len, h.toString());
                InputStream is = c.getInputStream();
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
                out.flush();
                return;
            } catch (IOException e) {
                if (ri + 1 >= chain.size()) throw e;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        send(out, 502, "text/plain", bytes("segment unavailable"), null);
    }

    private String rewriteUriAttributes(String line, String base, String ref) {
        Pattern p = Pattern.compile("URI=\"([^\"]+)\"");
        Matcher m = p.matcher(line);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String abs = resolve(base, m.group(1));
            String replacement = "URI=\"" + localHls("/hlsseg", abs, ref) + "\"";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private String localHls(String path, String url, String ref) {
        return path + "?url=" + enc(url) + "&ref=" + enc(ref) + "&t=" + enc(token);
    }

    // ----------------------------------------------------------------- DASH

    private void handleDash(OutputStream out, String url, String ref) throws IOException {
        url = normalizeUrl(url);
        if (url == null || url.isEmpty() || !isSafeUrl(url)) {
            send(out, 400, "text/plain", bytes("missing manifest"), null);
            return;
        }
        String referer = ref == null || ref.isEmpty() ? null : ref;
        String key = "dash:" + url + "|" + referer;
        CacheEntry hit = apiCacheGet(key, HLS_CACHE_MS);
        if (hit == null) {
            byte[] disk = diskGet(key, HLS_CACHE_MS);
            if (disk != null) hit = new CacheEntry(disk, "application/dash+xml; charset=utf-8");
        }
        if (hit != null) {
            send(out, 200, hit.type, hit.body, "Cache-Control: private, max-age=10\r\nX-SuperBox-Cache: HIT\r\n");
            return;
        }
        byte[] body = httpGetBytes(url, referer, 18000);
        if (body == null) {
            send(out, 502, "text/plain", bytes("manifest unavailable"), null);
            return;
        }
        String xml = new String(body, "UTF-8");
        if (xml.indexOf("<MPD") < 0) {
            send(out, 200, "application/octet-stream", body, "Cache-Control: no-store\r\n");
            return;
        }
        String rewritten = rewriteDash(xml, url);
        byte[] outBody = rewritten.getBytes("UTF-8");
        apiCachePut(key, outBody, "application/dash+xml; charset=utf-8");
        send(out, 200, "application/dash+xml; charset=utf-8", outBody,
                "Cache-Control: private, max-age=10\r\nX-SuperBox-Cache: MISS\r\n");
    }

    /* dash.js resolves relative segment URLs against the manifest URL, which
       is loopback here. Rewrite every media-bearing attribute to an absolute
       local proxy URL, preserving $Number$/$Time$/$RepresentationID$ tokens
       so dash.js can still expand them. */
    private String rewriteDash(String xml, String base) {
        xml = xml.replaceAll("(?is)<BaseURL>\\s*</BaseURL>", "");
        String attrBase = base;
        Pattern baseTag = Pattern.compile("(?is)<BaseURL>([^<]+)</BaseURL>");
        Matcher bm = baseTag.matcher(xml);
        StringBuffer bsb = new StringBuffer();
        while (bm.find()) {
            String value = bm.group(1).trim();
            if (value.isEmpty()) {
                bm.appendReplacement(bsb, "");
                continue;
            }
            String abs = resolve(base, value);
            boolean file = abs.matches("(?i).+\\.(mp4|m4s|m4v|m4a|webm|ts)(\\?.*)?$");
            if (file) {
                bm.appendReplacement(bsb, Matcher.quoteReplacement(
                        "<BaseURL>" + xmlEscape(localDashSeg(abs)) + "</BaseURL>"));
            } else {
                attrBase = abs;
                bm.appendReplacement(bsb, "");
            }
        }
        bm.appendTail(bsb);
        xml = bsb.toString();

        Pattern attr = Pattern.compile("(?i)(media|initialization|sourceURL|index)\\s*=\\s*([\"'])([^\"']+)\\2");
        Matcher m = attr.matcher(xml);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String name = m.group(1);
            String quote = m.group(2);
            String value = xmlUnescape(m.group(3));
            String abs = resolve(attrBase, value);
            String replacement = name + "=" + quote + xmlEscape(localDashSeg(abs)) + quote;
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private String localDashSeg(String url) {
        // encodeURIComponent leaves $ alone, so $Number$ survives for dash.js.
        String encoded = enc(url).replace("%24", "$");
        return "/dashseg?url=" + encoded + "&t=" + enc(token);
    }

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private static String xmlUnescape(String s) {
        return s.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"");
    }

    private static String resolve(String base, String value) {
        try {
            return new URL(new URL(base), value).toString();
        } catch (Exception e) {
            return value;
        }
    }

    // --------------------------------------------------------------- assets

    private void serveAsset(OutputStream out, String path) throws IOException {
        String file = "/".equals(path) ? "index.html" : path.replaceFirst("^/+", "");
        if (file.contains("..")) {
            send(out, 403, "text/plain", bytes("forbidden"), null);
            return;
        }
        String type = mime(file);
        try {
            AssetManager am = context.getAssets();
            byte[] body;
            if (file.endsWith(".js")) {
                synchronized (assetCache) {
                    body = assetCache.get(file);
                }
                if (body == null) {
                    try {
                        byte[] enc = readAll(am.open(file + ".enc"), 32 * 1024 * 1024);
                        body = decryptAsset(enc);
                    } catch (IOException missingEnc) {
                        body = readAll(am.open(file), 32 * 1024 * 1024);
                    }
                    synchronized (assetCache) {
                        if (assetCache.size() > 40) assetCache.clear();
                        assetCache.put(file, body);
                    }
                }
            } else {
                /* ONNX q8 model and asyncify wasm are ~23 MB and ~27 MB. */
                body = readAll(am.open(file), 40 * 1024 * 1024);
                if ("index.html".equals(file)) {
                    String html = new String(body, "UTF-8").replace("__SB_TOKEN_VALUE__", token);
                    body = html.getBytes("UTF-8");
                }
            }
            String cache = (file.endsWith(".html") || file.endsWith(".js") || file.endsWith(".css"))
                    ? "no-cache" : "public, max-age=86400";
            StringBuilder h = new StringBuilder();
            h.append("Cache-Control: ").append(cache).append("\r\n");
            h.append("X-Content-Type-Options: nosniff\r\n");
            h.append("Referrer-Policy: no-referrer\r\n");
            if ("index.html".equals(file)) {
                h.append("Content-Security-Policy: default-src 'self' http://127.0.0.1:*; ")
                        .append("script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; ")
                        .append("style-src 'self' 'unsafe-inline'; img-src * data: blob:; ")
                        .append("media-src * blob: data:; connect-src *; font-src * data:; ")
                        .append("worker-src blob: 'self'; frame-src *\r\n");
            }
            send(out, 200, type, body, h.toString());
        } catch (IOException e) {
            send(out, 404, "text/plain", bytes("not found"), null);
        }
    }

    private static byte[] decryptAsset(byte[] data) throws IOException {
        if (data == null || data.length < 29 || data[0] != 'S' || data[1] != 'B' || data[2] != 'X' || data[3] != '1') {
            return data;
        }
        try {
            byte[] key = hexBytes(BuildSecrets.AES_KEY_HEX);
            byte[] iv = new byte[12];
            System.arraycopy(data, 4, iv, 0, 12);
            int ctLen = data.length - 4 - 12 - 16;
            byte[] ct = new byte[ctLen];
            System.arraycopy(data, 16, ct, 0, ctLen);
            byte[] tag = new byte[16];
            System.arraycopy(data, data.length - 16, tag, 0, 16);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            byte[] plain = new byte[ctLen + 16];
            System.arraycopy(ct, 0, plain, 0, ctLen);
            System.arraycopy(tag, 0, plain, ctLen, 16);
            return cipher.doFinal(plain);
        } catch (Exception e) {
            throw new IOException("asset decrypt failed", e);
        }
    }

    private static byte[] hexBytes(String hex) {
        if (hex == null || hex.length() < 2) return new byte[0];
        int n = hex.length() / 2;
        byte[] out = new byte[n];
        for (int i = 0; i < n; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String mime(String file) {
        String f = file.toLowerCase(Locale.US);
        if (f.endsWith(".html")) return "text/html; charset=utf-8";
        if (f.endsWith(".js") || f.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (f.endsWith(".css")) return "text/css; charset=utf-8";
        if (f.endsWith(".json")) return "application/json; charset=utf-8";
        if (f.endsWith(".wasm")) return "application/wasm";
        if (f.endsWith(".png")) return "image/png";
        if (f.endsWith(".jpg") || f.endsWith(".jpeg")) return "image/jpeg";
        if (f.endsWith(".webp")) return "image/webp";
        if (f.endsWith(".svg")) return "image/svg+xml";
        if (f.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    // -------------------------------------------------------------- network

    /* Download lanes: the Shield tunnel and the host connection. `direct`
       deliberately bypasses the WARP proxy so a stalled tunnel never caps a
       large offline download; when the Shield is off both lanes are direct. */
    private HttpURLConnection openLane(String url, String ref, String range, boolean direct)
            throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url)
                .openConnection(direct ? Proxy.NO_PROXY : routeFor(url));
        c.setConnectTimeout(15000);
        c.setReadTimeout(45000);
        c.setInstanceFollowRedirects(true);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept", "*/*");
        c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
        c.setRequestProperty("Accept-Encoding", "identity");
        c.setRequestProperty("Connection", "close");
        if (ref != null && !ref.isEmpty()) c.setRequestProperty("Referer", ref);
        if (range != null) c.setRequestProperty("Range", range);
        return c;
    }

    private JSONObject resolveFreshStream(DownloadManager.Item it) throws Exception {
        if (it == null || it.meta == null) return null;
        String sid = it.meta.optString("subjectId", "");
        String dp = it.meta.optString("detailPath", "");
        if (!sid.isEmpty()) {
            if (dp.isEmpty()) dp = resolveDetailPath(sid, it.meta.optString("title", it.title));
            String se = String.valueOf(it.meta.optInt("se", it.season >= 0 ? it.season : 0));
            String ep = String.valueOf(it.meta.optInt("ep", it.episode >= 0 ? it.episode : 0));
            String ref = detailUrl(dp);
            String pq = buildPairQuery("subjectId", sid, "detailPath", dp, "se", se, "ep", ep);
            byte[] body = httpGetJsonBytes(API_BASE + "/subject/play?" + pq, ref, 22000);
            if (body != null && body.length > 0 && isValidJson(body)) {
                byte[] enriched = enrichPlayPayload(body, null, sid, dp, se, ep);
                JSONObject root = new JSONObject(new String(enriched, "UTF-8"));
                JSONObject sb = root.optJSONObject("sb");
                JSONArray qs = sb != null ? sb.optJSONArray("qualities") : null;
                if (qs != null && qs.length() > 0) {
                    int wantH = 0;
                    try { wantH = Integer.parseInt(it.quality.replaceAll("[^0-9]", "")); } catch (Exception ignored) {}
                    JSONObject chosen = qs.optJSONObject(0);
                    if (wantH > 0) {
                        for (int i = 0; i < qs.length(); i++) {
                            JSONObject q = qs.optJSONObject(i);
                            if (q != null && q.optInt("height", 0) == wantH) { chosen = q; break; }
                        }
                    }
                    if (chosen != null) {
                        String u = chosen.optString("url", "");
                        if (u.startsWith("//")) u = "https:" + u;
                        if (u.startsWith("http://") || u.startsWith("https://")) {
                            JSONObject out = new JSONObject();
                            out.put("url", u);
                            out.put("ref", ref);
                            String fmt = chosen.optString("format", "");
                            out.put("kind", fmt.toUpperCase(Locale.US).contains("HLS") || u.contains(".m3u8") ? "hls" : "mp4");
                            return out;
                        }
                    }
                }
            }
        }
        String page = it.meta.optString("page", "");
        if (!page.isEmpty() && isSafeUrl(page)) {
            JSONObject hit = sniff(page, null, 0);
            if (hit != null && hit.optBoolean("ok", false)) {
                String u = hit.optString("url", "");
                if (!u.isEmpty()) {
                    JSONObject out = new JSONObject();
                    out.put("url", u);
                    out.put("ref", page);
                    out.put("kind", u.contains(".m3u8") ? "hls" : "mp4");
                    return out;
                }
            }
        }
        return null;
    }

    private HttpURLConnection open(String url, String ref, String range,
                                   int connectMs, int readMs) throws IOException {
        return openWithProxy(url, ref, range, routeFor(url), connectMs, readMs);
    }

    private HttpURLConnection openWithRedirects(String url, String ref, String range,
                                                Proxy proxy, int connectMs, int readMs) throws IOException {
        String cur = url;
        for (int hop = 0; hop < 5; hop++) {
            HttpURLConnection c = openWithProxy(cur, ref, range, proxy, connectMs, readMs);
            c.setInstanceFollowRedirects(false);
            int code = c.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null || loc.isEmpty()) throw new IOException("redirect without Location");
                URL next = new URL(new URL(cur), loc);
                cur = next.toString();
                if (!isSafeUrl(cur)) throw new IOException("unsafe redirect target");
                continue;
            }
            return c;
        }
        throw new IOException("too many redirects");
    }

    private HttpURLConnection openWithProxy(String url, String ref, String range,
                                            Proxy proxy, int connectMs, int readMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection(proxy == null ? Proxy.NO_PROXY : proxy);
        c.setConnectTimeout(connectMs);
        c.setReadTimeout(readMs);
        c.setInstanceFollowRedirects(true);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", UA);
        String h = hostOf(url);
        boolean isMb = h != null && (h.contains("aoneroom") || h.contains("moviebox"));
        boolean isMdApi = "api.mangadex.org".equals(h);
        if (isMdApi) {
            c.setRequestProperty("User-Agent", "SuperBox/1.3 (+https://github.com/mohdziauddin2006-cloud/superbox)");
        }
        c.setRequestProperty("Accept", isMb ? "application/json, text/plain, */*" : "*/*");
        c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
        c.setRequestProperty("Accept-Encoding", range != null ? "identity" : "gzip, deflate, identity");
        c.setRequestProperty("Connection", "close");
        if (ref != null && !ref.isEmpty()) c.setRequestProperty("Referer", ref);
        if (range != null) c.setRequestProperty("Range", range);
        if (isMb) {
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Origin", SITE);
            c.setRequestProperty("X-Client-Info", "{\"timezone\":\"Asia/Calcutta\"}");
            c.setRequestProperty("X-Request-Lang", "en");
            c.setRequestProperty("X-Client-Token", mbToken());
        }
        return c;
    }

    private List<Proxy> buildRouteChain(String url) {
        List<Proxy> chain = new ArrayList<>(3);
        Proxy preferred = routeFor(url);
        if (preferred != null && preferred != Proxy.NO_PROXY) {
            chain.add(preferred);
            Proxy warpProxy = new Proxy(Proxy.Type.HTTP, new InetSocketAddress(VpnManager.HOST, VpnManager.PORT));
            if (vpn != null && !vpn.isBypassed() && vpn.isRelayOn() && vpn.isTunnelPortOpen()) {
                chain.add(warpProxy);
            }
        }
        chain.add(Proxy.NO_PROXY);
        return chain;
    }

    /** Resolve an IPv4 address via public DoH (Google / Cloudflare) so ISP DNS
        sinkholes (such as hijacked api.themoviedb.org) cannot break fallback. */
    private String resolveDohIp(String host) {
        if (host == null || host.isEmpty()) return null;
        long now = System.currentTimeMillis();
        synchronized (dohCache) {
            String[] e = dohCache.get(host);
            if (e != null && now - parseLong(e[1], 0L) < DOH_CACHE_MS) return e[0];
        }
        String[] endpoints = {
            "https://dns.google/resolve?name=" + enc(host) + "&type=A",
            "https://1.1.1.1/dns-query?name=" + enc(host) + "&type=A"
        };
        for (String ep : endpoints) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(ep).openConnection(Proxy.NO_PROXY);
                c.setConnectTimeout(4500);
                c.setReadTimeout(5500);
                c.setRequestProperty("Accept", "application/dns-json, application/json");
                c.setRequestProperty("Connection", "close");
                if (c.getResponseCode() != 200) continue;
                byte[] b = readHttpBody(c, c.getInputStream(), 65536);
                JSONObject j = new JSONObject(new String(b, "UTF-8"));
                JSONArray ans = j.optJSONArray("Answer");
                if (ans == null) continue;
                for (int i = 0; i < ans.length(); i++) {
                    JSONObject rec = ans.optJSONObject(i);
                    if (rec != null && rec.optInt("type", 0) == 1) {
                        String ip = rec.optString("data", "").trim();
                        if (ip.matches("^\\d+\\.\\d+\\.\\d+\\.\\d+$")) {
                            synchronized (dohCache) {
                                dohCache.put(host, new String[]{ip, String.valueOf(now)});
                            }
                            return ip;
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (c != null) c.disconnect();
            }
        }
        return null;
    }

    private HttpURLConnection openWithDoh(String url, String ref, String range,
                                          int connectMs, int readMs) throws IOException {
        URL u = new URL(url);
        if (!"https".equalsIgnoreCase(u.getProtocol())) {
            return openWithRedirects(url, ref, range, Proxy.NO_PROXY, connectMs, readMs);
        }
        final String host = u.getHost();
        final String ip = resolveDohIp(host);
        if (ip == null || ip.isEmpty()) return null;
        HttpURLConnection c = openWithProxy(url, ref, range, Proxy.NO_PROXY, connectMs, readMs);
        if (c instanceof HttpsURLConnection) {
            final SSLSocketFactory base = (SSLSocketFactory) SSLSocketFactory.getDefault();
            final int cm = connectMs;
            ((HttpsURLConnection) c).setSSLSocketFactory(new SSLSocketFactory() {
                @Override public String[] getDefaultCipherSuites() { return base.getDefaultCipherSuites(); }
                @Override public String[] getSupportedCipherSuites() { return base.getSupportedCipherSuites(); }
                @Override public Socket createSocket() throws IOException {
                    return new Socket() {
                        @Override public void connect(SocketAddress ep, int to) throws IOException {
                            int p = (ep instanceof InetSocketAddress) ? ((InetSocketAddress) ep).getPort() : 443;
                            super.connect(new InetSocketAddress(ip, p), to > 0 ? to : cm);
                        }
                    };
                }
                @Override public Socket createSocket(Socket s, String h, int p, boolean autoClose) throws IOException {
                    // Android OkHttp may open raw TCP via system DNS before handing it to SSLSocketFactory;
                    // swap in a fresh socket wired to the DoH IP if the remote IP doesn't match.
                    Socket target = s;
                    boolean swapped = false;
                    if (s == null || s.getInetAddress() == null
                            || !ip.equals(s.getInetAddress().getHostAddress())) {
                        try { if (s != null && autoClose) s.close(); } catch (Exception ignored) {}
                        target = new Socket();
                        target.connect(new InetSocketAddress(ip, p), cm);
                        swapped = true;
                    }
                    return base.createSocket(target, host, p, autoClose || swapped);
                }
                @Override public Socket createSocket(String h, int p) throws IOException {
                    Socket raw = new Socket();
                    raw.connect(new InetSocketAddress(ip, p), cm);
                    return base.createSocket(raw, host, p, true);
                }
                @Override public Socket createSocket(String h, int p, InetAddress la, int lp) throws IOException {
                    return createSocket(h, p);
                }
                @Override public Socket createSocket(InetAddress a, int p) throws IOException {
                    return createSocket(host, p);
                }
                @Override public Socket createSocket(InetAddress a, int p, InetAddress la, int lp) throws IOException {
                    return createSocket(host, p);
                }
            });
        }
        return c;
    }

    private static String mbToken() {
        long ts = System.currentTimeMillis() / 1000L;
        String sec = String.valueOf(ts);
        String rev = new StringBuilder(sec).reverse().toString();
        String md5;
        try {
            MessageDigest md = MessageDigest.getInstance("MD5");
            byte[] d = md.digest(rev.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            md5 = sb.toString();
        } catch (Exception e) {
            md5 = "";
        }
        return sec + "," + md5;
    }

    /** Every upstream connection rides the embedded tunnel when ready, or falls
        back cleanly instead of spinning on an unstarted local proxy socket. */
    private Proxy proxy() {
        if (vpn != null && vpn.isBypassed()) return Proxy.NO_PROXY;
        if (vpn != null) {
            Proxy regional = vpn.proxyRoute();
            if (regional != null) return regional;
            if (vpn.isOn() || vpn.isTunnelPortOpen()) {
                return new Proxy(Proxy.Type.HTTP,
                        new InetSocketAddress(VpnManager.HOST, VpnManager.PORT));
            }
        }
        return Proxy.NO_PROXY;
    }

    /* Moviebox's media CDN rejects WARP egress with 427, exactly like the
       desktop build documents. Catalogue, APIs and artwork stay inside the
       tunnel; only the signed MP4/HLS byte ranges use the direct route.
       nhplayer's r2 CDN (1hanime.com) throttles WARP the same way, so its
       verified media bytes are fetched directly while player.php, the API
       and artwork stay on the tunnel. */
    private Proxy routeFor(String url) {
        String h = hostOf(url);
        if (h != null && (h.equals("hakunaymatata.com") || h.endsWith(".hakunaymatata.com"))) {
            return Proxy.NO_PROXY;
        }
        if (h != null && (h.equals("1hanime.com") || h.endsWith(".1hanime.com"))) {
            return Proxy.NO_PROXY;
        }
        /* MangaDex rejects WARP egress with a bot challenge. Its API, at-home
           image hosts and cover uploads use the direct route while the Shield
           stays on; the rest of the app keeps the tunnel. */
        if (h != null && (h.equals("mangadex.org") || h.endsWith(".mangadex.org")
                || h.equals("mangadex.network") || h.endsWith(".mangadex.network"))) {
            return Proxy.NO_PROXY;
        }
        return proxy();
    }

    private String routeName(String url) {
        return routeFor(url) == Proxy.NO_PROXY ? "direct" : "warp";
    }

    // ---------------------------------------------------------- http helpers

    private static void writeHeaders(OutputStream out, int code, String type,
                                     long length, String extra) throws IOException {
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(code).append(' ').append(status(code)).append("\r\n");
        h.append("Content-Type: ").append(type == null ? "application/octet-stream" : type).append("\r\n");
        if (length >= 0) h.append("Content-Length: ").append(length).append("\r\n");
        h.append("Access-Control-Allow-Origin: *\r\n");
        h.append("Access-Control-Allow-Headers: *\r\n");
        h.append("Connection: close\r\n");
        if (extra != null) h.append(extra);
        h.append("\r\n");
        out.write(h.toString().getBytes("UTF-8"));
    }

    private static void send(OutputStream out, int code, String type,
                             byte[] body, String extra) throws IOException {
        byte[] b = body == null ? new byte[0] : body;
        writeHeaders(out, code, type, b.length, extra);
        out.write(b);
        out.flush();
    }

    private static void sendJson(OutputStream out, int code, String json) throws IOException {
        send(out, code, "application/json; charset=utf-8", bytes(json),
                "Cache-Control: no-store\r\n");
    }

    private static String status(int code) {
        if (code == 200) return "OK";
        if (code == 204) return "No Content";
        if (code == 206) return "Partial Content";
        if (code == 400) return "Bad Request";
        if (code == 403) return "Forbidden";
        if (code == 404) return "Not Found";
        if (code == 416) return "Range Not Satisfiable";
        if (code == 502) return "Bad Gateway";
        return "OK";
    }

    private static byte[] bytes(String s) {
        try { return s.getBytes("UTF-8"); } catch (Exception e) { return new byte[0]; }
    }

    // ------------------------------------------------------------- tunnel

    /* WebView has no SOCKS support, so the app server doubles as a local
       CONNECT proxy. Every tunnel is opened through the active route: the
       verified country relay when one is live, the WARP port otherwise, or a
       direct socket after a manual OFF. */
    private Socket openTunnel(String host, int port) throws IOException {
        if (vpn != null && vpn.isBypassed()) {
            Socket s = new Socket();
            s.connect(new InetSocketAddress(host, port), 12000);
            return s;
        }
        if (vpn != null && vpn.isRelayOn()) {
            try {
                String rh = vpn.relayHost();
                int rp = vpn.relayPort();
                if ("socks5".equals(vpn.relayProto())) return socksTunnel(rh, rp, host, port);
                return httpTunnel(rh, rp, host, port);
            } catch (IOException ignored) {}
        }
        if (vpn != null && (vpn.isOn() || vpn.isTunnelPortOpen())) {
            try {
                return httpTunnel(VpnManager.HOST, VpnManager.PORT, host, port);
            } catch (IOException ignored) {}
        }
        Socket direct = new Socket();
        direct.connect(new InetSocketAddress(host, port), 12000);
        return direct;
    }

    private void tunnel(Socket client, BufferedInputStream in, OutputStream out, String target)
            throws IOException {
        int colon = target.lastIndexOf(':');
        if (colon <= 0) {
            send(out, 400, "text/plain", bytes("bad CONNECT target"), null);
            return;
        }
        String host = target.substring(0, colon);
        int port;
        try {
            port = Integer.parseInt(target.substring(colon + 1));
        } catch (Exception e) {
            send(out, 400, "text/plain", bytes("bad CONNECT port"), null);
            return;
        }
        Socket upstream = null;
        try {
            upstream = openTunnel(host, port);
            out.write(bytes("HTTP/1.1 200 Connection Established\r\nProxy-Agent: SuperBox\r\n\r\n"));
            out.flush();
            client.setSoTimeout(0);
            final Socket up = upstream;
            final InputStream uin = up.getInputStream();
            final Socket down = client;
            Thread back = new Thread(new Runnable() {
                @Override public void run() {
                    try { copy(uin, out); } catch (IOException ignored) {}
                    finally { closeQuietly(up); closeQuietly(down); }
                }
            }, "superbox-tunnel-back");
            back.setDaemon(true);
            back.start();
            copy(in, up.getOutputStream());
        } finally {
            closeQuietly(upstream);
            closeQuietly(client);
        }
    }

    private void forwardAbsolute(BufferedInputStream in, OutputStream out, String method,
                                 String target, Map<String, String> headers) throws IOException {
        URL u;
        try { u = new URL(target); } catch (Exception e) {
            send(out, 400, "text/plain", bytes("bad proxy URL"), null);
            return;
        }
        String host = u.getHost();
        int port = u.getPort() > 0 ? u.getPort() : 80;
        Socket upstream = null;
        try {
            upstream = openTunnel(host, port);
            StringBuilder req = new StringBuilder();
            req.append(method).append(' ').append(target).append(" HTTP/1.1\r\n");
            for (Map.Entry<String, String> e : headers.entrySet()) {
                String k = e.getKey();
                if ("proxy-connection".equals(k) || "connection".equals(k)) continue;
                req.append(k).append(": ").append(e.getValue()).append("\r\n");
            }
            req.append("Connection: close\r\n\r\n");
            OutputStream uout = upstream.getOutputStream();
            uout.write(bytes(req.toString()));
            long len = 0;
            try { len = Long.parseLong(headers.containsKey("content-length") ? headers.get("content-length") : "0"); }
            catch (Exception ignored) {}
            copyN(in, uout, len);
            uout.flush();
            copy(upstream.getInputStream(), out);
        } finally {
            closeQuietly(upstream);
        }
    }

    private static Socket socksTunnel(String proxyHost, int proxyPort, String host, int port)
            throws IOException {
        Socket s = new Socket();
        s.connect(new InetSocketAddress(proxyHost, proxyPort), 12000);
        s.setSoTimeout(15000);
        OutputStream out = s.getOutputStream();
        InputStream in = s.getInputStream();
        out.write(new byte[]{5, 1, 0});
        out.flush();
        byte[] hello = readN(in, 2);
        if (hello[0] != 5 || hello[1] != 0) {
            closeQuietly(s);
            throw new IOException("SOCKS5 auth rejected");
        }
        byte[] name = host.getBytes("UTF-8");
        ByteArrayOutputStream req = new ByteArrayOutputStream();
        req.write(5);
        req.write(1);
        req.write(0);
        req.write(3);
        req.write(name.length);
        req.write(name);
        req.write((port >> 8) & 0xff);
        req.write(port & 0xff);
        out.write(req.toByteArray());
        out.flush();
        byte[] head = readN(in, 4);
        if (head[1] != 0) {
            closeQuietly(s);
            throw new IOException("SOCKS5 connect rejected (" + head[1] + ")");
        }
        int addrLen = head[3] == 1 ? 4 : head[3] == 4 ? 16 : head[3] == 3 ? (readN(in, 1)[0] & 0xff) : 0;
        if (addrLen > 0) readN(in, addrLen);
        readN(in, 2);
        s.setSoTimeout(0);
        return s;
    }

    private static Socket httpTunnel(String proxyHost, int proxyPort, String host, int port)
            throws IOException {
        Socket s = new Socket();
        s.connect(new InetSocketAddress(proxyHost, proxyPort), 12000);
        s.setSoTimeout(15000);
        String req = "CONNECT " + host + ":" + port + " HTTP/1.1\r\nHost: " + host + ":" + port
                + "\r\nProxy-Connection: keep-alive\r\n\r\n";
        s.getOutputStream().write(bytes(req));
        s.getOutputStream().flush();
        InputStream in = s.getInputStream();
        String status = readLine(in);
        if (status == null || !status.contains(" 200")) {
            closeQuietly(s);
            throw new IOException("CONNECT rejected: " + status);
        }
        String line;
        int guard = 0;
        while ((line = readLine(in)) != null && !line.isEmpty() && ++guard < 80) { }
        s.setSoTimeout(0);
        return s;
    }

    private static byte[] readN(InputStream in, int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new IOException("unexpected end of stream");
            off += r;
        }
        return b;
    }

    private static void copyN(InputStream in, OutputStream out, long n) throws IOException {
        byte[] buf = new byte[16384];
        long left = n;
        while (left > 0) {
            int r = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (r < 0) break;
            out.write(buf, 0, r);
            left -= r;
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[32768];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n == 0) continue;
            out.write(buf, 0, n);
            out.flush();
        }
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c != null) {
            try { c.close(); } catch (IOException ignored) { }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(128);
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
            if (b.size() > 8192) break;
        }
        if (c < 0 && b.size() == 0) return null;
        return b.toString("UTF-8");
    }

    private static byte[] readHttpBody(HttpURLConnection c, InputStream in, int max) throws IOException {
        if (in == null) return new byte[0];
        String enc = c.getContentEncoding();
        String encLow = enc == null ? "" : enc.toLowerCase(Locale.US);
        PushbackInputStream pb = new PushbackInputStream(in, 2);
        byte[] head = new byte[2];
        int n = pb.read(head, 0, 2);
        if (n > 0) pb.unread(head, 0, n);
        boolean gzipMagic = n == 2 && (head[0] & 0xff) == 0x1f && (head[1] & 0xff) == 0x8b;
        InputStream stream = pb;
        if (gzipMagic || encLow.contains("gzip")) {
            stream = new GZIPInputStream(pb);
        } else if (encLow.contains("deflate")) {
            stream = new InflaterInputStream(pb);
        }
        return readAll(stream, max);
    }

    private static byte[] readAll(InputStream in, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(16384);
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) {
            if (out.size() + n > max) throw new IOException("response too large");
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static void skipFully(InputStream in, long n) throws IOException {
        byte[] buf = new byte[32768];
        long left = n;
        while (left > 0) {
            int r = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (r < 0) throw new IOException("unexpected end of stream");
            left -= r;
        }
    }

    private static long parseLong(String s, long fallback) {
        if (s == null) return fallback;
        try { return Long.parseLong(s.trim()); } catch (Exception e) { return fallback; }
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return "";
        }
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> out = new HashMap<>();
        if (q == null || q.isEmpty()) return out;
        for (String part : q.split("&")) {
            if (part.isEmpty()) continue;
            int eq = part.indexOf('=');
            String k = eq >= 0 ? part.substring(0, eq) : part;
            String v = eq >= 0 ? part.substring(eq + 1) : "";
            String dk = k;
            String dv = v;
            try { dk = URLDecoder.decode(k, "UTF-8"); } catch (Exception ignored) {}
            try { dv = URLDecoder.decode(v.replace("+", "%2B"), "UTF-8"); } catch (Exception ignored) {}
            out.put(dk, dv);
        }
        return out;
    }

    // ---------------------------------------------------------------- caches

    private static boolean needsToken(String path) {
        return path.startsWith("/api/")
                || "/page".equals(path) || "/extract".equals(path)
                || path.startsWith("/tmdb/3/")
                || "/img".equals(path) || "/stream".equals(path) || "/raw".equals(path)
                || "/hls".equals(path) || "/hlsseg".equals(path)
                || "/dash".equals(path) || "/dashseg".equals(path);
    }

    private static String stripToken(String query) {
        if (query == null) return "";
        return query.replaceAll("(^|&)t=[^&]*", "").replaceAll("^&", "");
    }

    private static boolean isSafeUrl(String url) {
        try {
            URL u = new URL(url);
            String proto = u.getProtocol();
            if (!"http".equalsIgnoreCase(proto) && !"https".equalsIgnoreCase(proto)) return false;
            String host = u.getHost();
            if (host == null || host.isEmpty()) return false;
            String h = host.toLowerCase(Locale.US);
            if (h.equals("localhost") || h.endsWith(".local") || h.equals("0.0.0.0")) return false;
            if (h.startsWith("127.") || h.startsWith("10.") || h.startsWith("192.168.")
                    || h.startsWith("169.254.") || h.startsWith("0.")) return false;
            if (h.matches("172\\.(1[6-9]|2[0-9]|3[01])\\..*")) return false;
            if (h.equals("[::1]") || h.equals("::1")) return false;
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private synchronized CacheEntry apiCacheGet(String key, long ttl) {
        CacheEntry e = apiCache.get(key);
        if (e == null) return null;
        if (System.currentTimeMillis() - e.at > ttl) {
            apiCache.remove(key);
            apiCacheBytes -= e.body.length;
            if (apiCacheBytes < 0) apiCacheBytes = 0;
            return null;
        }
        return e;
    }

    private synchronized void apiCachePut(String key, byte[] body) {
        apiCachePut(key, body, "application/json; charset=utf-8");
    }

    private synchronized void apiCachePut(String key, byte[] body, String type) {
        if (body == null || body.length == 0) return;
        CacheEntry old = apiCache.put(key, new CacheEntry(body, type));
        if (old != null) apiCacheBytes -= old.body.length;
        apiCacheBytes += body.length;
        /* LRU + hard byte ceiling: page/image/HLS bodies evict the least
           recently used entries instead of clearing the whole cache. */
        java.util.Iterator<Map.Entry<String, CacheEntry>> it = apiCache.entrySet().iterator();
        while ((apiCache.size() > API_CACHE_MAX || apiCacheBytes > API_CACHE_BYTES) && it.hasNext()) {
            Map.Entry<String, CacheEntry> eldest = it.next();
            apiCacheBytes -= eldest.getValue().body.length;
            it.remove();
        }
        if (apiCacheBytes < 0) apiCacheBytes = 0;
        diskPut(key, body);
    }

    private static String sha256(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) {
            return String.valueOf(s.hashCode());
        }
    }

    private byte[] diskGet(String key, long ttl) {
        try {
            File f = new File(diskDir, sha256(key) + ".bin");
            if (!f.isFile()) return null;
            if (ttl > 0 && System.currentTimeMillis() - f.lastModified() > ttl) {
                f.delete();
                return null;
            }
            if (f.length() > 24L * 1024L * 1024L) return null;
            FileInputStream in = new FileInputStream(f);
            try {
                return readAll(in, 24 * 1024 * 1024);
            } finally {
                try { in.close(); } catch (IOException ignored) {}
            }
        } catch (Exception e) {
            return null;
        }
    }

    private void diskPut(String key, byte[] body) {
        if (body == null || body.length == 0) return;
        try {
            File f = new File(diskDir, sha256(key) + ".bin");
            File tmp = new File(diskDir, f.getName() + ".tmp");
            FileOutputStream out = new FileOutputStream(tmp);
            try {
                out.write(body);
                out.flush();
            } finally {
                try { out.close(); } catch (IOException ignored) {}
            }
            if (f.exists()) f.delete();
            if (!tmp.renameTo(f)) tmp.delete();
            if (++diskWrites % 40 == 0) trimDisk();
        } catch (Exception e) {
            Log.w(TAG, "disk cache: " + e.getMessage());
        }
    }

    private void trimDisk() {
        try {
            File[] files = diskDir.listFiles();
            if (files == null) return;
            long now = System.currentTimeMillis();
            long total = 0;
            for (File f : files) {
                if (!f.isFile()) continue;
                if (now - f.lastModified() > 10L * 24L * 60L * 60L * 1000L) {
                    f.delete();
                    continue;
                }
                total += f.length();
            }
            if (total > 384L * 1024L * 1024L) {
                java.util.Arrays.sort(files, new java.util.Comparator<File>() {
                    @Override public int compare(File a, File b) {
                        return Long.compare(a.lastModified(), b.lastModified());
                    }
                });
                for (File f : files) {
                    if (total <= 256L * 1024L * 1024L) break;
                    total -= f.length();
                    f.delete();
                }
            }
        } catch (Exception ignored) {}
    }

    private synchronized byte[] chunkGet(String key) {
        return chunkCache.get(key);
    }

    private synchronized void chunkPut(String key, byte[] data) {
        if (data == null || data.length > 1024 * 1024) return;
        if (chunkCache.containsKey(key)) return;
        chunkCache.put(key, data);
        chunkCacheBytes += data.length;
        while (chunkCacheBytes > CHUNK_CACHE_LIMIT && !chunkCache.isEmpty()) {
            String first = chunkCache.keySet().iterator().next();
            byte[] old = chunkCache.remove(first);
            if (old != null) chunkCacheBytes -= old.length;
        }
    }

    private static class Meta {
        final long total;
        final String type;
        final boolean ranges;
        final long at = System.currentTimeMillis();
        Meta(long total, String type, boolean ranges) {
            this.total = total;
            this.type = type;
            this.ranges = ranges;
        }
    }

    private static class CacheEntry {
        final byte[] body;
        final String type;
        final long at = System.currentTimeMillis();
        CacheEntry(byte[] body, String type) {
            this.body = body;
            this.type = type;
        }
    }
}
