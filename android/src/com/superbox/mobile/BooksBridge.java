package com.superbox.mobile;

import android.content.Context;
import android.util.Base64;
import android.util.Log;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Android Books & PDFs bridge (PDF Room, PDF Drive, OceanofPDF, ReadAnyBook)
 * matching desktop/books.js with shared strict NSFW_BOOK_RE filtering,
 * serialized host probes, instant verified HTML ingest, pure Java EPUB
 * chapter extraction, and HTTP 206 byte-range serving for PDF.js.
 */
public final class BooksBridge {

    private static final String TAG = "SuperBoxBooks";
    private static final long CACHE_TTL_MS = 10L * 60L * 1000L;
    private static final long FILE_TTL_MS = 3L * 60L * 1000L;
    private static final int MIN_BOOK_BYTES = 8192;
    private static final String UA = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36";

    /* Shared boundary-safe filter across Desktop & Android (hides Savita/Velamma/18+ from public UI). */
    public static final Pattern NSFW_BOOK_RE = Pattern.compile(
            "(?:^|[^a-z0-9])(?:savita|savita[-_\\s]*bhabhi|velamma|kirtu|miss[-_\\s]*ritu|guddi|rosy|bhabhi|"
            + "indian[-_\\s]*porn|kamasutra|kama[-_\\s]*sutra|erotica|erotic|smut|porn|porn[-_\\s]*comics?|"
            + "hentai|doujin|doujinshi|ecchi|xxx|nsfw|18\\+|adult[-_\\s]*only|bdsm|milf|incest|taboo|"
            + "uncensored|playboy|penthouse|fetish|explicit[-_\\s]*sex|sex[-_\\s]*positions|sex[-_\\s]*stories|"
            + "naughty[-_\\s]*or[-_\\s]*nice|shamelessly|dark[-_\\s]*erotica|incognitymous)(?:$|[^a-z0-9])",
            Pattern.CASE_INSENSITIVE);

    private static final Pattern BAD_EXT_RE = Pattern.compile("\\.(?:exe|bat|cmd|msi|scr|vbs|vbe|ps1|js|jse|wsf|com|pif|jar|dll|sys|lnk|hta)(?:[?#\"]|$)", Pattern.CASE_INSENSITIVE);
    private static final String[] PDFROOM_NORMAL_CATS = new String[]{"fiction", "non-fiction", "self-help", "comics", "manga"};

    public interface VerifyLauncher {
        JSONObject verify(String sourceId, String verifyUrl);
    }

    private static final class CacheEntry<T> {
        final long ts;
        final T data;
        CacheEntry(T data) { this.ts = System.currentTimeMillis(); this.data = data; }
    }

    public static final class PrepareJob {
        public final String id;
        public volatile String stage = "resolving"; // resolving | downloading | ready | error
        public volatile long receivedBytes = 0L;
        public volatile long totalBytes = 0L;
        public volatile int percent = 0;
        public volatile String format = "pdf";
        public volatile String mimeType = "application/pdf";
        public volatile String title = "Book";
        public volatile String error = "";
        public volatile File file = null;
        public volatile JSONArray chapters = null;
        public final long createdAt = System.currentTimeMillis();

        PrepareJob(String id, String fmt, String title) {
            this.id = id;
            this.format = fmt;
            this.mimeType = "epub".equals(fmt) ? "application/epub+zip" : "application/pdf";
            this.title = title;
        }
    }

    public static final class FetchedBook {
        public final String format;
        public final String mimeType;
        public final String title;
        public final byte[] bytes;
        public final JSONArray chapters;

        FetchedBook(String format, String mimeType, String title, byte[] bytes, JSONArray chapters) {
            this.format = format;
            this.mimeType = mimeType;
            this.title = title;
            this.bytes = bytes;
            this.chapters = chapters;
        }
    }

    private final Context context;
    private final File tempCacheDir;
    private final Map<String, CacheEntry<JSONObject>> browseCache = new ConcurrentHashMap<>();
    private final Map<String, CacheEntry<JSONObject>> detailCache = new ConcurrentHashMap<>();
    private final Map<String, PrepareJob> prepareJobs = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Object> hostLocks = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, String> verifiedCookies = new ConcurrentHashMap<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private volatile VerifyLauncher verifyLauncher = null;

    public BooksBridge(Context ctx) {
        this.context = ctx.getApplicationContext();
        this.tempCacheDir = new File(this.context.getCacheDir(), "sb-books-cache");
        if (!tempCacheDir.exists()) tempCacheDir.mkdirs();
    }

    public void setVerifyLauncher(VerifyLauncher launcher) {
        this.verifyLauncher = launcher;
    }

    public static String verifyUrlFor(String source) {
        String s = source == null ? "" : source.toLowerCase(Locale.US).trim();
        if ("pdfroom".equals(s) || s.startsWith("pdfroom-")) return "https://pdfroom.com/";
        if ("pdfdrive".equals(s)) return "https://pdfdrive.com.co/";
        if ("oceanofpdf".equals(s)) return "https://oceanofpdf.com/";
        if ("readanybook".equals(s)) return "https://lib.readanybook.com/en/";
        return "";
    }

    public static String extractSlug(String url) {
        try {
            String p = URLDecoder.decode(new URL(url).getPath(), "UTF-8");
            return p.replaceAll("^/+|/+$", "");
        } catch (Exception e) {
            return url == null ? "" : url;
        }
    }

    public static boolean isAdultEntry(JSONObject it) {
        if (it == null) return false;
        String url = it.optString("url", "");
        String rawSlug = it.optString("slug", extractSlug(url));
        String cleanSlug = rawSlug.replaceAll("[-_/]+", " ");
        StringBuilder tags = new StringBuilder();
        JSONArray ta = it.optJSONArray("tags");
        if (ta != null) for (int i = 0; i < ta.length(); i++) tags.append(' ').append(ta.optString(i, ""));
        String hay = it.optString("title", "") + " " + rawSlug + " " + cleanSlug + " "
                + it.optString("author", "") + " " + it.optString("genre", "") + " "
                + it.optString("desc", "") + " " + url + " " + tags;
        return NSFW_BOOK_RE.matcher(hay).find();
    }

    private Object lockForUrl(String urlStr) {
        String host = "default";
        try { host = new URL(urlStr).getHost().replaceAll("(?i)^www\\.", "").toLowerCase(Locale.US); } catch (Exception ignored) {}
        Object existing = hostLocks.get(host);
        if (existing != null) return existing;
        Object fresh = new Object();
        Object prev = hostLocks.putIfAbsent(host, fresh);
        return prev != null ? prev : fresh;
    }

    public JSONObject browse(String rawSource, String rawCat, String qIn, int pageIn, boolean adult) {
        String[] sc = resolveSourceAndCategory(rawSource, rawCat);
        String src = sc[0];
        String cat = sc[1];
        String q = qIn == null ? "" : qIn.trim();
        int page = Math.max(1, pageIn);

        if (!adult && !q.isEmpty() && NSFW_BOOK_RE.matcher(q).find()) {
            return emptyBrowse(src, cat, q, page, false);
        }

        String key = src + "|" + cat + "|" + q.toLowerCase(Locale.US) + "|" + page + "|" + (adult ? "1" : "0");
        CacheEntry<JSONObject> ce = browseCache.get(key);
        if (ce != null && System.currentTimeMillis() - ce.ts < CACHE_TTL_MS) {
            return ce.data;
        }

        String[] targets;
        if ("all".equals(src)) {
            targets = adult ? new String[]{"pdfroom", "oceanofpdf", "readanybook"}
                    : new String[]{"pdfroom", "pdfdrive", "oceanofpdf", "readanybook"};
        } else {
            targets = new String[]{src};
        }

        final Map<String, List<JSONObject>> listsMap = new ConcurrentHashMap<>();
        final Map<String, JSONObject> statusMap = new ConcurrentHashMap<>();
        List<Thread> ts = new ArrayList<>();
        for (final String id : targets) {
            Thread t = new Thread(new Runnable() {
                @Override public void run() {
                    JSONObject st = new JSONObject();
                    try {
                        List<JSONObject> res = browseSingle(id, q, page, adult, "pdfroom".equals(id) ? cat : "");
                        listsMap.put(id, res);
                        st.put("id", id).put("ok", true).put("blocked", false).put("verifyUrl", "").put("count", res.size()).put("error", "");
                    } catch (Exception e) {
                        boolean blk = String.valueOf(e.getMessage()).toLowerCase(Locale.US).contains("cloudflare");
                        try {
                            st.put("id", id).put("ok", false).put("blocked", blk)
                                    .put("verifyUrl", blk ? verifyUrlFor(id) : "")
                                    .put("count", 0).put("error", String.valueOf(e.getMessage()));
                        } catch (Exception ignored) {}
                    }
                    statusMap.put(id, st);
                }
            });
            t.start();
            ts.add(t);
        }
        long deadline = System.currentTimeMillis() + 11_000L;
        for (Thread t : ts) {
            long rem = Math.max(10L, deadline - System.currentTimeMillis());
            try { t.join(rem); } catch (InterruptedException ignored) {}
        }

        List<List<JSONObject>> lists = new ArrayList<>();
        JSONArray sourcesJson = new JSONArray();
        String firstBlockedUrl = "";
        for (String id : targets) {
            JSONObject st = statusMap.get(id);
            if (st != null) {
                sourcesJson.put(st);
                if (st.optBoolean("blocked", false) && firstBlockedUrl.isEmpty()) {
                    firstBlockedUrl = st.optString("verifyUrl", "");
                }
                List<JSONObject> l = listsMap.get(id);
                if (l != null && !l.isEmpty()) lists.add(l);
            } else {
                try {
                    String vu = verifyUrlFor(id);
                    sourcesJson.put(new JSONObject().put("id", id).put("ok", false).put("blocked", !vu.isEmpty())
                            .put("verifyUrl", vu).put("count", 0).put("error", "timeout"));
                } catch (Exception ignored) {}
            }
        }

        List<JSONObject> rawMerged = new ArrayList<>();
        int maxL = 0;
        for (List<JSONObject> l : lists) maxL = Math.max(maxL, l.size());
        for (int i = 0; i < maxL; i++) {
            for (List<JSONObject> l : lists) {
                if (i < l.size()) rawMerged.add(l.get(i));
            }
        }

        Set<String> seen = new HashSet<>();
        JSONArray items = new JSONArray();
        for (JSONObject it : rawMerged) {
            String u = it.optString("url", "");
            if (u.isEmpty() || !seen.add(u)) continue;
            if (!adult && isAdultEntry(it)) continue;
            try { it.put("adult", adult); } catch (Exception ignored) {}
            items.put(it);
        }

        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
            out.put("source", src);
            out.put("category", cat);
            out.put("q", q);
            out.put("page", page);
            out.put("adult", adult);
            out.put("hasMore", items.length() >= 6);
            out.put("blocked", !"all".equals(src) && !firstBlockedUrl.isEmpty() && items.length() == 0);
            out.put("verifyUrl", (!"all".equals(src) && !firstBlockedUrl.isEmpty()) ? firstBlockedUrl : "");
            out.put("items", items);
            out.put("sources", sourcesJson);
        } catch (Exception ignored) {}
        if (items.length() > 0) browseCache.put(key, new CacheEntry<>(out));
        return out;
    }

    public JSONObject verifySource(String rawSource, boolean adult) {
        String[] sc = resolveSourceAndCategory(rawSource, "");
        String src = "all".equals(sc[0]) ? "oceanofpdf" : sc[0];
        String vUrl = verifyUrlFor(src);
        if (verifyLauncher == null) {
            try {
                return new JSONObject().put("ok", false).put("verified", false).put("source", src)
                        .put("verifyUrl", vUrl).put("error", "Verification window unavailable");
            } catch (Exception e) { return new JSONObject(); }
        }
        JSONObject vRes = verifyLauncher.verify(src, vUrl);
        if (vRes == null) vRes = new JSONObject();
        if (vRes.optBoolean("verified", false)) {
            String ck = vRes.optString("cookies", "");
            String finUrl = vRes.optString("finalUrl", vUrl);
            if (!ck.isEmpty()) {
                try { verifiedCookies.put(new URL(finUrl).getHost().toLowerCase(Locale.US), ck); } catch (Exception ignored) {}
            }
            String html = vRes.optString("html", "");
            vRes.remove("html");
            if (!html.isEmpty()) {
                JSONObject ing = ingestVerifiedHtml(src, html, finUrl, sc[1], adult);
                try {
                    vRes.put("items", ing.optJSONArray("items"));
                    vRes.put("count", ing.optInt("count", 0));
                } catch (Exception ignored) {}
            }
        }
        return vRes;
    }

    public JSONObject ingestVerifiedHtml(String rawSource, String html, String pageUrl, String catIn, boolean adult) {
        String[] sc = resolveSourceAndCategory(rawSource, catIn);
        String src = "all".equals(sc[0]) ? "oceanofpdf" : sc[0];
        String origin = "https://oceanofpdf.com";
        try { URL u = new URL(pageUrl); origin = u.getProtocol() + "://" + u.getHost(); } catch (Exception ignored) {}

        List<JSONObject> parsed = Collections.emptyList();
        if ("pdfroom".equals(src)) parsed = parsePdfRoomCards(html, origin, 30);
        else if ("pdfdrive".equals(src)) parsed = parsePdfDriveCards(html, origin);
        else if ("oceanofpdf".equals(src)) parsed = parseOceanOfPdfCards(html, origin);
        else if ("readanybook".equals(src)) parsed = parseReadAnyBookCards(html, origin);

        JSONArray items = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (JSONObject it : parsed) {
            String u = it.optString("url", "");
            if (u.isEmpty() || !seen.add(u)) continue;
            if (!adult && isAdultEntry(it)) continue;
            try { it.put("adult", adult); } catch (Exception ignored) {}
            items.put(it);
        }

        if (items.length() > 0) {
            JSONObject payload = new JSONObject();
            try {
                payload.put("ok", true).put("source", src).put("category", sc[1]).put("q", "")
                        .put("page", 1).put("adult", adult).put("hasMore", items.length() >= 6)
                        .put("blocked", false).put("verifyUrl", "").put("items", items)
                        .put("sources", new JSONArray().put(new JSONObject().put("id", src).put("ok", true)
                                .put("blocked", false).put("verifyUrl", "").put("count", items.length()).put("error", "")));
                browseCache.put(src + "|" + sc[1] + "||1|" + (adult ? "1" : "0"), new CacheEntry<>(payload));
                browseCache.put(src + "|||1|" + (adult ? "1" : "0"), new CacheEntry<>(payload));
            } catch (Exception ignored) {}
        }
        JSONObject out = new JSONObject();
        try { out.put("ok", true).put("source", src).put("items", items).put("count", items.length()); } catch (Exception ignored) {}
        return out;
    }

    public JSONObject detail(String rawSource, String url, boolean adult) throws Exception {
        String[] sc = resolveSourceAndCategory(rawSource, "");
        String src = "all".equals(sc[0]) ? "pdfroom" : sc[0];
        if (url == null || !url.matches("(?i)^https?://.*")) throw new IllegalArgumentException("Book URL is required");
        if (!adult && (NSFW_BOOK_RE.matcher(url).find() || NSFW_BOOK_RE.matcher(extractSlug(url)).find())) {
            throw new SecurityException("Restricted title");
        }
        String key = src + "|" + url;
        CacheEntry<JSONObject> ce = detailCache.get(key);
        if (ce != null && System.currentTimeMillis() - ce.ts < CACHE_TTL_MS) {
            if (!adult && isAdultEntry(ce.data)) throw new SecurityException("Restricted title");
            return ce.data;
        }

        JSONObject d;
        if ("pdfdrive".equals(src)) d = detailPdfDrive(url);
        else if ("oceanofpdf".equals(src)) d = detailOceanOfPdf(url);
        else if ("readanybook".equals(src)) d = detailReadAnyBook(url);
        else d = detailPdfRoom(url);

        detailCache.put(key, new CacheEntry<>(d));
        if (!adult && isAdultEntry(d)) throw new SecurityException("Restricted title");
        return d;
    }

    // ---------------------------------------------------------------- prepare + stream + epub

    public JSONObject prepareBook(JSONObject req) throws Exception {
        String src = req.optString("source", "pdfroom");
        String url = req.optString("url", "").trim();
        String wantFmt = req.optString("format", "pdf").toLowerCase(Locale.US);
        String title = req.optString("title", "Book");
        boolean adult = req.optBoolean("adult", false);
        if (url.isEmpty()) throw new IllegalArgumentException("Book URL required");

        String jobId = sha256Hex(src + "|" + wantFmt + "|" + url).substring(0, 20);
        File cachedFile = new File(tempCacheDir, jobId + ("epub".equals(wantFmt) ? ".epub" : ".pdf"));
        if (cachedFile.isFile() && cachedFile.length() >= MIN_BOOK_BYTES) {
            PrepareJob ready = new PrepareJob(jobId, wantFmt, title);
            ready.stage = "ready";
            ready.file = cachedFile;
            ready.totalBytes = cachedFile.length();
            ready.receivedBytes = cachedFile.length();
            ready.percent = 100;
            if ("epub".equals(wantFmt)) ready.chapters = parseEpubBytes(readFileBytes(cachedFile));
            prepareJobs.put(jobId, ready);
            return jobJson(ready);
        }

        PrepareJob existing = prepareJobs.get(jobId);
        if (existing != null && ("resolving".equals(existing.stage) || "downloading".equals(existing.stage))) {
            return jobJson(existing);
        }

        final PrepareJob job = new PrepareJob(jobId, "epub".equals(wantFmt) ? "epub" : "pdf", title);
        prepareJobs.put(jobId, job);
        final String fSrc = src, fUrl = url, fFmt = job.format, fTitle = title;
        final boolean fAdult = adult;
        workers.execute(new Runnable() {
            @Override public void run() {
                try {
                    FetchedBook fb = resolveAndFetchBook(fSrc, fUrl, fFmt, fTitle, fAdult);
                    job.format = fb.format;
                    job.mimeType = fb.mimeType;
                    job.title = fb.title;
                    job.chapters = fb.chapters;
                    job.totalBytes = fb.bytes.length;
                    job.receivedBytes = fb.bytes.length;
                    job.percent = 100;
                    if (!"html".equals(fb.format) && fb.bytes.length > 0) {
                        File outF = new File(tempCacheDir, job.id + ("epub".equals(fb.format) ? ".epub" : ".pdf"));
                        try (FileOutputStream os = new FileOutputStream(outF)) { os.write(fb.bytes); }
                        job.file = outF;
                    }
                    job.stage = "ready";
                } catch (Exception e) {
                    job.stage = "error";
                    job.error = String.valueOf(e.getMessage());
                }
            }
        });
        return jobJson(job);
    }

    public JSONObject getJobStatus(String jobId) {
        PrepareJob j = prepareJobs.get(jobId);
        return j == null ? null : jobJson(j);
    }

    public boolean serveStream(String jobId, OutputStream out, String rangeHeader, String method) throws IOException {
        PrepareJob j = prepareJobs.get(jobId);
        if (j == null || j.file == null || !j.file.isFile()) return false;
        File f = j.file;
        long total = f.length();
        long start = 0L, end = total - 1L;
        boolean ranged = false;
        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            String spec = rangeHeader.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                try {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (a.isEmpty()) start = Math.max(0L, total - Long.parseLong(b));
                    else {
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
            return true;
        }
        if (end >= total) end = total - 1;
        long len = end - start + 1L;
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(ranged ? "206 Partial Content" : "200 OK").append("\r\n");
        h.append("Content-Type: ").append(j.mimeType).append("\r\n");
        h.append("Content-Length: ").append(len).append("\r\n");
        h.append("Accept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n");
        if (ranged) h.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        h.append("Connection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        if ("HEAD".equalsIgnoreCase(method)) return true;

        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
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

    public JSONObject getEpubChapters(String cacheId, String src, String url, String title, boolean adult) throws Exception {
        if (cacheId != null && !cacheId.isEmpty()) {
            PrepareJob j = prepareJobs.get(cacheId);
            if (j != null && j.chapters != null && j.chapters.length() > 0) {
                return new JSONObject().put("ok", true).put("title", j.title).put("format", j.format).put("chapters", j.chapters);
            }
            File f = new File(tempCacheDir, cacheId + ".epub");
            if (f.isFile()) {
                JSONArray ch = parseEpubBytes(readFileBytes(f));
                return new JSONObject().put("ok", true).put("title", "Book").put("format", "epub").put("chapters", ch);
            }
        }
        FetchedBook fb = resolveAndFetchBook(src, url, "epub", title, adult);
        JSONArray ch = fb.chapters != null ? fb.chapters : parseEpubBytes(fb.bytes);
        return new JSONObject().put("ok", true).put("title", fb.title).put("format", fb.format).put("chapters", ch);
    }

    public FetchedBook resolveAndFetchBook(String src, String bookUrl, String wantFmt, String title, boolean adult) throws Exception {
        JSONObject d = detail(src, bookUrl, adult);
        String effTitle = (title != null && !title.isEmpty()) ? title : d.optString("title", "Book");
        JSONArray files = d.optJSONArray("files");
        if (files == null) files = new JSONArray();
        List<JSONObject> cands = new ArrayList<>();
        for (int i = 0; i < files.length(); i++) {
            JSONObject f = files.optJSONObject(i);
            if (f != null && !"CAPTURE".equalsIgnoreCase(f.optString("method"))) cands.add(f);
        }
        Collections.sort(cands, new java.util.Comparator<JSONObject>() {
            @Override public int compare(JSONObject a, JSONObject b) {
                String af = a.optString("format", "").toLowerCase(Locale.US);
                String bf = b.optString("format", "").toLowerCase(Locale.US);
                int am = af.equals(wantFmt) ? 0 : ("html".equals(af) ? 2 : 1);
                int bm = bf.equals(wantFmt) ? 0 : ("html".equals(bf) ? 2 : 1);
                return Integer.compare(am, bm);
            }
        });

        for (JSONObject f : cands) {
            String method = f.optString("method", "GET").toUpperCase(Locale.US);
            String u = f.optString("url", "");
            String ref = f.optString("referer", bookUrl);
            try {
                if ("SCRAPE".equals(method)) {
                    String html = fetchHtml(u, ref, 12000);
                    JSONArray chaps = extractReadAnyBookChapters(html);
                    if (chaps.length() > 0) {
                        return new FetchedBook("html", "text/html; charset=utf-8", effTitle,
                                ("<h1>" + effTitle + "</h1>").getBytes(StandardCharsets.UTF_8), chaps);
                    }
                    continue;
                }
                byte[] bin = "POST".equals(method)
                        ? postFormBytes(u, ref, f.optJSONObject("formFields"), 25000)
                        : fetchBinaryDirect(u, ref, 30000);
                if (bin == null || bin.length < MIN_BOOK_BYTES) continue;
                String sig = validateMagic(bin);
                if ("pdf".equals(sig)) {
                    return new FetchedBook("pdf", "application/pdf", effTitle, bin, null);
                }
                if ("epub".equals(sig)) {
                    JSONArray chaps = parseEpubBytes(bin);
                    return new FetchedBook("epub", "application/epub+zip", effTitle, bin, chaps);
                }
            } catch (Exception ignored) {}
        }
        throw new IOException("Book PDF/EPUB file unavailable right now (source challenge or mirror offline).");
    }

    // ---------------------------------------------------------------- adapters

    private static String[] resolveSourceAndCategory(String rawSrc, String rawCat) {
        String s = rawSrc == null ? "all" : rawSrc.toLowerCase(Locale.US).trim();
        if (s.isEmpty()) s = "all";
        String c = rawCat == null ? "" : rawCat.toLowerCase(Locale.US).trim();
        if ("pdfroom-porn".equals(s) || "porn-comics".equals(s)) { s = "pdfroom"; c = "porn-comics"; }
        else if ("pdfroom-erotica".equals(s) || "erotica".equals(s)) { s = "pdfroom"; c = "erotica"; }
        else if ("pdfroom-velamma".equals(s) || "velamma".equals(s)) { s = "pdfroom"; c = "velamma"; }
        return new String[]{s, c};
    }

    private List<JSONObject> browseSingle(String id, String q, int page, boolean adult, String cat) throws Exception {
        if ("pdfdrive".equals(id)) {
            String base = "https://pdfdrive.com.co";
            String term = !q.isEmpty() ? q : (adult ? "erotica romance" : "");
            String url = !term.isEmpty()
                    ? (page == 1 ? base + "/?s=" + enc(term) : base + "/page/" + page + "/?s=" + enc(term))
                    : (page > 1 ? base + "/page/" + page + "/" : base + "/");
            return parsePdfDriveCards(fetchHtml(url, base + "/", 9500), base);
        }
        if ("oceanofpdf".equals(id)) {
            String base = "https://oceanofpdf.com";
            String term = !q.isEmpty() ? q : (adult ? "erotica romance" : "");
            String url = !term.isEmpty()
                    ? (base + "/page/" + page + "/?s=" + enc(term))
                    : (page > 1 ? base + "/recently-added/page/" + page + "/" : base + "/");
            return parseOceanOfPdfCards(fetchHtml(url, base + "/", 6500), base);
        }
        if ("readanybook".equals(id)) {
            String term = !q.isEmpty() ? q : (adult ? "erotica" : "");
            String[] bases = new String[]{"https://lib.readanybook.com/en/", "https://www.readanybook.com/en/"};
            Exception lastErr = null;
            for (String b : bases) {
                try {
                    String u = !term.isEmpty()
                            ? (b + "search?q=" + enc(term) + (page > 1 ? "&page=" + page : ""))
                            : (b + (page > 1 ? "?page=" + page : ""));
                    List<JSONObject> list = parseReadAnyBookCards(fetchHtml(u, b, 6500), new URL(b).getProtocol() + "://" + new URL(b).getHost());
                    if (!list.isEmpty()) return list;
                } catch (Exception e) { lastErr = e; }
            }
            if (lastErr != null) throw lastErr;
            return Collections.emptyList();
        }
        // PDF Room
        String base = "https://pdfroom.com";
        if (adult) {
            if (!q.isEmpty()) {
                return parsePdfRoomCards(fetchHtml(base + "/search?query=" + enc(q) + (page > 1 ? "&page=" + page : ""), base + "/", 9500), base, 30);
            }
            String path = "/category/porn-comics";
            if ("erotica".equals(cat)) path = "/category/erotica";
            else if ("velamma".equals(cat)) path = "/category/velamma/new";
            return parsePdfRoomCards(fetchHtml(base + path + "?page=" + page, base + "/", 9500), base, 30);
        }
        String url = base + "/";
        if (!q.isEmpty()) {
            url = base + "/search?query=" + enc(q) + (page > 1 ? "&page=" + page : "");
        } else {
            boolean knownCat = false;
            for (String nc : PDFROOM_NORMAL_CATS) if (nc.equals(cat)) { knownCat = true; break; }
            if (knownCat) url = base + "/category/" + cat + "?page=" + page;
            else if (page > 1) {
                String rot = PDFROOM_NORMAL_CATS[(page - 2) % PDFROOM_NORMAL_CATS.length];
                int cp = ((page - 2) / PDFROOM_NORMAL_CATS.length) + 1;
                url = base + "/category/" + rot + "?page=" + cp;
            }
        }
        List<JSONObject> list = parsePdfRoomCards(fetchHtml(url, base + "/", 9500), base, 30);
        List<JSONObject> clean = new ArrayList<>();
        for (JSONObject it : list) if (!isAdultEntry(it)) clean.add(it);
        return clean;
    }

    private List<JSONObject> parsePdfRoomCards(String html, String base, int limit) {
        List<JSONObject> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        Matcher cm = Pattern.compile("<div class=\"flex flex-col md:flex-row\">([\\s\\S]*?)(?=<div class=\"flex flex-col md:flex-row\">|<nav role=\"navigation\"|<footer|$)", Pattern.CASE_INSENSITIVE).matcher(html);
        while (cm.find() && out.size() < limit) {
            String block = cm.group(1);
            Matcher lm = Pattern.compile("<a\\b[^>]*href=\"([^\"]*?/books/[^\"]+)\"[^>]*>", Pattern.CASE_INSENSITIVE).matcher(block);
            if (!lm.find()) continue;
            String itemUrl = absUrl(lm.group(1), base);
            if (itemUrl.isEmpty() || !seen.add(itemUrl)) continue;
            String h4 = match1("<h4[^>]*>([\\s\\S]*?)</h4>", block);
            String title = stripTags(h4.isEmpty() ? attrOf(lm.group(0), "title") : h4);
            if (title.length() < 2) continue;
            JSONArray tags = new JSONArray();
            Matcher tm = Pattern.compile("category/[^\"]+\">\\s*\\+?\\s*([^<]+)</a>", Pattern.CASE_INSENSITIVE).matcher(block);
            while (tm.find()) tags.put(stripTags(tm.group(1)));
            try {
                JSONObject o = new JSONObject();
                o.put("id", b64Url(itemUrl)).put("source", "pdfroom").put("sourceName", "PDF Room")
                        .put("title", clip(title, 140)).put("slug", extractSlug(itemUrl)).put("author", "")
                        .put("cover", firstImgSrc(block, base)).put("url", itemUrl).put("format", "PDF")
                        .put("formats", new JSONArray().put("PDF")).put("tags", tags)
                        .put("desc", clip(stripTags(block), 220)).put("genre", "PDF · PDF Room").put("ref", base + "/");
                out.add(o);
            } catch (Exception ignored) {}
        }
        return out;
    }

    private List<JSONObject> parsePdfDriveCards(String html, String base) {
        List<JSONObject> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        Matcher cm = Pattern.compile("<div class=\"bav bav1\">([\\s\\S]*?)(?=<div class=\"bav bav1\">|<div class=\"paginador\"|<footer|$)", Pattern.CASE_INSENSITIVE).matcher(html);
        while (cm.find() && out.size() < 36) {
            String block = cm.group(1);
            Matcher lm = Pattern.compile("<a\\b[^>]*href=\"([^\"]+)\"[^>]*>", Pattern.CASE_INSENSITIVE).matcher(block);
            if (!lm.find()) continue;
            String itemUrl = absUrl(lm.group(1), base);
            if (itemUrl.isEmpty() || !seen.add(itemUrl) || itemUrl.matches("(?i).*(?:/category/|/tag/).*")) continue;
            String sp = match1("<span class=\"title\">([\\s\\S]*?)</span>", block);
            String title = stripTags(sp.isEmpty() ? attrOf(lm.group(0), "title") : sp).replaceAll("(?i)\\s+PDF$", "").trim();
            if (title.isEmpty()) continue;
            try {
                out.add(new JSONObject().put("id", b64Url(itemUrl)).put("source", "pdfdrive").put("sourceName", "PDF Drive")
                        .put("title", title).put("slug", extractSlug(itemUrl)).put("author", "")
                        .put("cover", firstImgSrc(block, base)).put("url", itemUrl).put("desc", clip(stripTags(block), 220))
                        .put("format", "PDF").put("formats", new JSONArray().put("PDF"))
                        .put("genre", "PDF · PDF Drive").put("ref", base + "/"));
            } catch (Exception ignored) {}
        }
        return out;
    }

    private List<JSONObject> parseOceanOfPdfCards(String html, String base) {
        List<JSONObject> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        Matcher cm = Pattern.compile("<article\\b[^>]*>([\\s\\S]*?)</article>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (cm.find() && out.size() < 24) {
            String block = cm.group(1);
            Matcher lm = Pattern.compile("<h[1-4][^>]*class=\"[^\"]*entry-title[^\"]*\"[^>]*>[\\s\\S]*?<a\\b[^>]*href=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(block);
            if (!lm.find()) {
                lm = Pattern.compile("<a\\b[^>]*rel=\"bookmark\"[^>]*href=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(block);
                if (!lm.find()) continue;
            }
            String itemUrl = absUrl(lm.group(1), base);
            if (itemUrl.isEmpty() || !seen.add(itemUrl)) continue;
            String title = stripTags(lm.group(2)).replaceAll("(?i)^\\[(?:PDF|EPUB)[^\\]]*\\]\\s*", "").trim();
            if (title.isEmpty()) continue;
            boolean hasEpub = block.matches("(?is).*\\bEPUB\\b.*");
            JSONArray fmts = new JSONArray().put("PDF");
            if (hasEpub) fmts.put("EPUB");
            try {
                out.add(new JSONObject().put("id", b64Url(itemUrl)).put("source", "oceanofpdf").put("sourceName", "OceanofPDF")
                        .put("title", title).put("slug", extractSlug(itemUrl)).put("author", "")
                        .put("cover", firstImgSrc(block, base)).put("url", itemUrl).put("desc", clip(stripTags(block), 220))
                        .put("format", "PDF").put("formats", fmts).put("genre", "Book · OceanofPDF").put("ref", base + "/"));
            } catch (Exception ignored) {}
        }
        return out;
    }

    private List<JSONObject> parseReadAnyBookCards(String html, String base) {
        List<JSONObject> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        Matcher cm = Pattern.compile("<(?:div|li|article)\\b[^>]*class=\"[^\"]*(?:book|item|preview|thumb|card)[^\"]*\"[^>]*>([\\s\\S]*?)</(?:div|li|article)>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (cm.find() && out.size() < 30) {
            String block = cm.group(1);
            Matcher lm = Pattern.compile("<a\\b[^>]*href=\"([^\"]*(?:/ebook|/book|/read|/en/)[^\"]*)\"[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(block);
            if (!lm.find()) continue;
            String itemUrl = absUrl(lm.group(1), base);
            if (itemUrl.isEmpty() || !seen.add(itemUrl) || itemUrl.matches("(?i).*/(?:login|register|genre|category|author)/?$")) continue;
            String ht = match1("<h[1-5][^>]*>([\\s\\S]*?)</h[1-5]>", block);
            String title = stripTags(ht.isEmpty() ? lm.group(2) : ht);
            if (title.length() < 2) continue;
            try {
                out.add(new JSONObject().put("id", b64Url(itemUrl)).put("source", "readanybook").put("sourceName", "ReadAnyBook")
                        .put("title", clip(title, 140)).put("slug", extractSlug(itemUrl)).put("author", "")
                        .put("cover", firstImgSrc(block, base)).put("url", itemUrl).put("desc", clip(stripTags(block), 220))
                        .put("format", "EPUB").put("formats", new JSONArray().put("EPUB").put("PDF").put("HTML"))
                        .put("genre", "Book · ReadAnyBook").put("ref", base + "/"));
            } catch (Exception ignored) {}
        }
        return out;
    }

    private JSONObject detailPdfRoom(String bookUrl) throws Exception {
        String base = "https://pdfroom.com";
        String html = fetchHtml(bookUrl, base + "/", 10000);
        String title = stripTags(match1("<h1[^>]*>([\\s\\S]*?)</h1>", html)).replaceAll("(?i)\\s*\\(PDF\\)\\s*$", "").trim();
        if (title.isEmpty()) title = "Book";
        String cover = firstImgSrc(html, base);
        JSONArray files = new JSONArray();
        Set<String> seen = new HashSet<>();
        Matcher rm = Pattern.compile("edit\\?mode=reader#source=([^\"'&\\s<>]+)", Pattern.CASE_INSENSITIVE).matcher(html);
        while (rm.find()) {
            try {
                String dec = URLDecoder.decode(rm.group(1), "UTF-8");
                if (dec.matches("(?i)^https?://.*") && seen.add(dec) && !BAD_EXT_RE.matcher(dec).find()) {
                    files.put(new JSONObject().put("format", "PDF").put("method", "GET").put("url", dec).put("referer", "https://app.pdfroom.com/"));
                }
            } catch (Exception ignored) {}
        }
        Matcher dm = Pattern.compile("https?://(?:f\\.)?openpdfs\\.org/[^\"'&\\s<>]+\\.pdf(?:\\?[^\"'&\\s<>]*)?", Pattern.CASE_INSENSITIVE).matcher(html);
        while (dm.find()) {
            String u = dm.group(0);
            if (seen.add(u)) files.put(new JSONObject().put("format", "PDF").put("method", "GET").put("url", u).put("referer", "https://app.pdfroom.com/"));
        }
        Matcher idm = Pattern.compile("/books/[^/]+/([A-Za-z0-9_-]{6,24})(?:[/?#]|$)").matcher(bookUrl);
        if (idm.find()) {
            String fu = "https://f.openpdfs.org/" + idm.group(1) + ".pdf";
            if (seen.add(fu)) files.put(new JSONObject().put("format", "PDF").put("method", "GET").put("url", fu).put("referer", "https://app.pdfroom.com/"));
        }
        return new JSONObject().put("source", "pdfroom").put("sourceName", "PDF Room").put("id", b64Url(bookUrl))
                .put("url", bookUrl).put("title", title).put("author", "").put("cover", cover).put("desc", "")
                .put("format", "PDF").put("formats", new JSONArray().put("PDF")).put("files", files).put("ref", bookUrl);
    }

    private JSONObject detailPdfDrive(String bookUrl) throws Exception {
        String base = "https://pdfdrive.com.co";
        String html = fetchHtml(bookUrl, base + "/", 10000);
        String title = stripTags(match1("<h1[^>]*>([\\s\\S]*?)</h1>", html)).replaceAll("(?i)\\s+PDF$", "").trim();
        if (title.isEmpty()) title = "Book";
        JSONArray files = new JSONArray();
        Set<String> seen = new HashSet<>();
        Matcher pm = Pattern.compile("href=\"(https?://[^\"]+\\.(?:pdf|epub)[^\"]*)\"", Pattern.CASE_INSENSITIVE).matcher(html);
        while (pm.find()) {
            String u = absUrl(pm.group(1), base);
            if (!u.isEmpty() && seen.add(u) && !BAD_EXT_RE.matcher(u).find()) {
                files.put(new JSONObject().put("format", u.toLowerCase(Locale.US).contains(".epub") ? "EPUB" : "PDF")
                        .put("method", "GET").put("url", u).put("referer", bookUrl));
            }
        }
        String dlUrl = bookUrl.replaceAll("\\?.*$", "") + "?download=links&opt=1";
        try {
            String dlHtml = fetchHtml(dlUrl, bookUrl, 9000);
            Matcher lm = Pattern.compile("href=\"(https?://[^\"]+)\"", Pattern.CASE_INSENSITIVE).matcher(dlHtml);
            while (lm.find()) {
                String u = absUrl(lm.group(1), base);
                if (!u.isEmpty() && seen.add(u) && !BAD_EXT_RE.matcher(u).find()
                        && (u.toLowerCase(Locale.US).contains(".pdf") || u.toLowerCase(Locale.US).contains(".epub") || u.contains("wp-content"))) {
                    files.put(new JSONObject().put("format", u.toLowerCase(Locale.US).contains(".epub") ? "EPUB" : "PDF")
                            .put("method", "GET").put("url", u).put("referer", dlUrl));
                }
            }
        } catch (Exception ignored) {}
        return new JSONObject().put("source", "pdfdrive").put("sourceName", "PDF Drive").put("id", b64Url(bookUrl))
                .put("url", bookUrl).put("title", title).put("author", "").put("cover", firstImgSrc(html, base))
                .put("desc", "").put("format", "PDF").put("formats", new JSONArray().put("PDF")).put("files", files).put("ref", bookUrl);
    }

    private JSONObject detailOceanOfPdf(String bookUrl) throws Exception {
        String base = "https://oceanofpdf.com";
        String html = fetchHtml(bookUrl, base + "/", 9000);
        String title = stripTags(match1("<h1[^>]*>([\\s\\S]*?)</h1>", html)).replaceAll("(?i)^\\[(?:PDF|EPUB)[^\\]]*\\]\\s*", "").trim();
        if (title.isEmpty()) title = "Book";
        JSONArray files = new JSONArray();
        Matcher fm = Pattern.compile("<form\\b[^>]*action=\"([^\"]*Fetching_Resource\\.php[^\"]*)\"[^>]*>([\\s\\S]*?)</form>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (fm.find()) {
            String actionUrl = absUrl(fm.group(1), bookUrl);
            JSONObject fields = new JSONObject();
            Matcher im = Pattern.compile("<input\\b[^>]*>", Pattern.CASE_INSENSITIVE).matcher(fm.group(2));
            while (im.find()) {
                String name = attrOf(im.group(0), "name");
                String val = attrOf(im.group(0), "value");
                if (!name.isEmpty()) fields.put(name, val);
            }
            String fmt = (fields.optString("filename") + " " + fields.optString("file")).toLowerCase(Locale.US).contains(".epub") ? "EPUB" : "PDF";
            files.put(new JSONObject().put("format", fmt).put("method", "POST").put("url", actionUrl).put("formFields", fields).put("referer", bookUrl));
        }
        return new JSONObject().put("source", "oceanofpdf").put("sourceName", "OceanofPDF").put("id", b64Url(bookUrl))
                .put("url", bookUrl).put("title", title).put("author", "").put("cover", firstImgSrc(html, bookUrl))
                .put("desc", "").put("format", "PDF").put("formats", new JSONArray().put("PDF").put("EPUB")).put("files", files).put("ref", bookUrl);
    }

    private JSONObject detailReadAnyBook(String bookUrl) throws Exception {
        String origin = "https://lib.readanybook.com";
        try { URL u = new URL(bookUrl); origin = u.getProtocol() + "://" + u.getHost(); } catch (Exception ignored) {}
        String html = fetchHtml(bookUrl, origin + "/en/", 9000);
        String title = stripTags(match1("<h1[^>]*>([\\s\\S]*?)</h1>", html));
        if (title.isEmpty()) title = "Book";
        JSONArray files = new JSONArray();
        files.put(new JSONObject().put("format", "HTML").put("method", "SCRAPE").put("url", bookUrl).put("referer", bookUrl));
        return new JSONObject().put("source", "readanybook").put("sourceName", "ReadAnyBook").put("id", b64Url(bookUrl))
                .put("url", bookUrl).put("title", title).put("author", "").put("cover", firstImgSrc(html, origin))
                .put("desc", "").put("format", "EPUB").put("formats", new JSONArray().put("EPUB").put("HTML")).put("files", files).put("ref", bookUrl);
    }

    // ---------------------------------------------------------------- HTTP + EPUB parsing

    private String fetchHtml(String urlStr, String referer, int timeoutMs) throws Exception {
        synchronized (lockForUrl(urlStr)) {
            HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection(Proxy.NO_PROXY);
            c.setConnectTimeout(Math.min(8000, timeoutMs));
            c.setReadTimeout(timeoutMs);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
            c.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
            if (referer != null && !referer.isEmpty()) c.setRequestProperty("Referer", referer);
            String ck = cookieFor(urlStr);
            if (!ck.isEmpty()) c.setRequestProperty("Cookie", ck);
            int code = c.getResponseCode();
            byte[] raw = readAllLimited(code >= 200 && code < 400 ? c.getInputStream() : c.getErrorStream(), 4 * 1024 * 1024);
            c.disconnect();
            String text = new String(raw, StandardCharsets.UTF_8);
            if (isCfGate(text) || code == 403 || code == 503) {
                throw new IOException("Cloudflare verification required (HTTP " + code + ")");
            }
            return text;
        }
    }

    private byte[] fetchBinaryDirect(String urlStr, String referer, int timeoutMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection(Proxy.NO_PROXY);
        c.setConnectTimeout(10000);
        c.setReadTimeout(timeoutMs);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", UA);
        if (referer != null && !referer.isEmpty()) c.setRequestProperty("Referer", referer);
        String ck = cookieFor(urlStr);
        if (!ck.isEmpty()) c.setRequestProperty("Cookie", ck);
        int code = c.getResponseCode();
        if (code < 200 || code >= 400) { c.disconnect(); return null; }
        byte[] out = readAllLimited(c.getInputStream(), 80 * 1024 * 1024);
        c.disconnect();
        return out;
    }

    private byte[] postFormBytes(String urlStr, String referer, JSONObject fields, int timeoutMs) throws IOException {
        StringBuilder form = new StringBuilder();
        if (fields != null) {
            java.util.Iterator<String> ks = fields.keys();
            while (ks.hasNext()) {
                String k = ks.next();
                if (form.length() > 0) form.append('&');
                form.append(URLEncoder.encode(k, "UTF-8")).append('=').append(URLEncoder.encode(fields.optString(k, ""), "UTF-8"));
            }
        }
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection(Proxy.NO_PROXY);
        c.setConnectTimeout(10000);
        c.setReadTimeout(timeoutMs);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        if (referer != null && !referer.isEmpty()) c.setRequestProperty("Referer", referer);
        String ck = cookieFor(urlStr);
        if (!ck.isEmpty()) c.setRequestProperty("Cookie", ck);
        byte[] body = form.toString().getBytes(StandardCharsets.UTF_8);
        c.setFixedLengthStreamingMode(body.length);
        try (OutputStream os = c.getOutputStream()) { os.write(body); }
        int code = c.getResponseCode();
        if (code < 200 || code >= 400) { c.disconnect(); return null; }
        byte[] out = readAllLimited(c.getInputStream(), 80 * 1024 * 1024);
        c.disconnect();
        return out;
    }

    private String cookieFor(String urlStr) {
        try {
            String host = new URL(urlStr).getHost().toLowerCase(Locale.US);
            String mem = verifiedCookies.get(host);
            String wv = CookieManager.getInstance().getCookie(urlStr);
            if (mem != null && !mem.isEmpty() && wv != null && !wv.isEmpty()) return mem + "; " + wv;
            if (mem != null && !mem.isEmpty()) return mem;
            return wv == null ? "" : wv;
        } catch (Exception e) { return ""; }
    }

    public static JSONArray parseEpubBytes(byte[] epubBytes) {
        JSONArray out = new JSONArray();
        if (epubBytes == null || epubBytes.length < 32) return out;
        try (ZipInputStream zin = new ZipInputStream(new ByteArrayInputStream(epubBytes))) {
            ZipEntry ze;
            int idx = 1;
            while ((ze = zin.getNextEntry()) != null && idx <= 250) {
                String name = ze.getName().toLowerCase(Locale.US);
                if (!ze.isDirectory() && (name.endsWith(".xhtml") || name.endsWith(".html") || name.endsWith(".htm"))
                        && !name.contains("nav.") && !name.contains("toc.")) {
                    byte[] raw = readAllLimited(zin, 2 * 1024 * 1024);
                    String txt = stripTags(new String(raw, StandardCharsets.UTF_8)
                            .replaceAll("(?is)<(?:script|style)[^>]*>[\\s\\S]*?</(?:script|style)>", "")
                            .replaceAll("(?i)</(?:p|div|h[1-6]|li|blockquote)>", "\n\n"));
                    txt = txt.replaceAll("[ \\t]+", " ").replaceAll("\\n{3,}", "\n\n").trim();
                    if (txt.length() >= 40) {
                        out.put(new JSONObject().put("no", idx).put("title", "Chapter " + idx).put("text", txt));
                        idx++;
                    }
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    private static JSONArray extractReadAnyBookChapters(String html) {
        JSONArray out = new JSONArray();
        List<String> paras = new ArrayList<>();
        Matcher pm = Pattern.compile("<p\\b[^>]*>([\\s\\S]*?)</p>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (pm.find()) {
            String t = stripTags(pm.group(1));
            if (t.length() >= 25) paras.add(t);
        }
        int chunk = 18;
        for (int i = 0; i < paras.size(); i += chunk) {
            StringBuilder sb = new StringBuilder();
            for (int k = i; k < Math.min(paras.size(), i + chunk); k++) {
                if (sb.length() > 0) sb.append("\n\n");
                sb.append(paras.get(k));
            }
            try {
                int no = (i / chunk) + 1;
                out.put(new JSONObject().put("no", no).put("title", "Section " + no).put("text", sb.toString()));
            } catch (Exception ignored) {}
        }
        return out;
    }

    public static String validateMagic(byte[] b) {
        if (b == null || b.length < MIN_BOOK_BYTES) return "";
        String head = new String(b, 0, Math.min(16, b.length), StandardCharsets.ISO_8859_1).trim();
        if (head.startsWith("%PDF-")) return "pdf";
        if (b[0] == 0x50 && b[1] == 0x4B && b[2] == 0x03 && b[3] == 0x04) return "epub";
        return "";
    }

    // ---------------------------------------------------------------- utils

    private static JSONObject emptyBrowse(String src, String cat, String q, int page, boolean adult) {
        JSONObject j = new JSONObject();
        try {
            j.put("ok", true).put("source", src).put("category", cat).put("q", q).put("page", page)
                    .put("adult", adult).put("hasMore", false).put("items", new JSONArray()).put("sources", new JSONArray());
        } catch (Exception ignored) {}
        return j;
    }

    private JSONObject jobJson(PrepareJob j) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", !"error".equals(j.stage)).put("ready", "ready".equals(j.stage))
                    .put("jobId", j.id).put("id", j.id).put("stage", j.stage)
                    .put("streamUrl", "/api/books/stream/" + j.id)
                    .put("chaptersUrl", (j.chapters != null && j.chapters.length() > 0) ? ("/api/books/epub?cacheId=" + j.id) : "")
                    .put("mimeType", j.mimeType).put("format", j.format)
                    .put("bytes", j.totalBytes).put("receivedBytes", j.receivedBytes)
                    .put("totalBytes", j.totalBytes).put("percent", j.percent)
                    .put("title", j.title).put("error", j.error);
        } catch (Exception ignored) {}
        return o;
    }

    private static boolean isCfGate(String html) {
        if (html == null) return true;
        String head = html.substring(0, Math.min(5000, html.length())).toLowerCase(Locale.US);
        return head.contains("just a moment") || head.contains("cf-chl") || head.contains("verify you are human")
                || head.contains("challenge-platform/h/") || head.contains("attention required");
    }

    private static String match1(String regex, String s) {
        Matcher m = Pattern.compile(regex, Pattern.CASE_INSENSITIVE).matcher(s);
        return m.find() ? m.group(1) : "";
    }

    private static String attrOf(String tag, String name) {
        Matcher m = Pattern.compile("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", Pattern.CASE_INSENSITIVE).matcher(tag);
        if (!m.find()) return "";
        for (int i = 1; i <= 3; i++) if (m.group(i) != null) return m.group(i).trim();
        return "";
    }

    private static String firstImgSrc(String block, String base) {
        Matcher m = Pattern.compile("<img\\b[^>]*>", Pattern.CASE_INSENSITIVE).matcher(block);
        while (m.find()) {
            String tag = m.group(0);
            String u = attrOf(tag, "data-src");
            if (u.isEmpty()) u = attrOf(tag, "data-lazy-src");
            if (u.isEmpty()) u = attrOf(tag, "src");
            String abs = absUrl(u, base);
            if (!abs.isEmpty() && !abs.matches("(?i).*(?:pixel|spacer|1x1|avatar|logo|icon|pdfroom3\\.svg|blank\\.gif).*")) {
                return abs;
            }
        }
        return "";
    }

    private static String absUrl(String raw, String base) {
        if (raw == null || raw.trim().isEmpty()) return "";
        String s = raw.replace("\\/", "/").trim();
        if (s.startsWith("//")) s = "https:" + s;
        if (s.matches("(?i)^(?:data|javascript|mailto|tel):.*")) return "";
        try { return new URL(new URL(base), s).toString(); } catch (Exception e) { return ""; }
    }

    private static String stripTags(String html) {
        if (html == null) return "";
        return html.replaceAll("<[^>]*>", " ")
                .replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                .replace("&quot;", "\"").replace("&#39;", "'")
                .replaceAll("\\s+", " ").trim();
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); } catch (Exception e) { return ""; }
    }

    private static String b64Url(String s) {
        return Base64.encodeToString(s.getBytes(StandardCharsets.UTF_8), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String clip(String s, int max) {
        return s.length() > max ? s.substring(0, max) : s;
    }

    private static byte[] readAllLimited(InputStream in, int maxBytes) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) {
            bos.write(buf, 0, n);
            if (bos.size() >= maxBytes) break;
        }
        return bos.toByteArray();
    }

    private static byte[] readFileBytes(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            return readAllLimited(in, 80 * 1024 * 1024);
        }
    }

    private static String sha256Hex(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format(Locale.US, "%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) { return String.valueOf(s.hashCode()); }
    }
}
