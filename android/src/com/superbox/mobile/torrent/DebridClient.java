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
import java.util.Locale;

/**
 * Optional Debrid instant-link resolver (Real-Debrid, AllDebrid, TorBox).
 * Returns null cleanly if unconfigured or unavailable so playback falls back to libtorrent4j.
 */
public final class DebridClient {

    public static final class Resolved {
        public final String provider;
        public final String streamUrl;
        public final String mimeType;
        public final String fileName;
        public final long sizeBytes;

        Resolved(String provider, String streamUrl, String mimeType, String fileName, long sizeBytes) {
            this.provider = provider;
            this.streamUrl = streamUrl;
            this.mimeType = mimeType;
            this.fileName = fileName;
            this.sizeBytes = sizeBytes;
        }
    }

    private DebridClient() {}

    public static Resolved resolveWithDebrid(String magnet, int fileIdx, TorrentConfig cfg) {
        if (magnet == null || !magnet.toLowerCase(Locale.US).startsWith("magnet:") || cfg == null) return null;
        String rd = cfg.getRealDebridKey();
        if (!rd.isEmpty()) {
            try {
                Resolved hit = resolveRealDebrid(magnet, rd, fileIdx);
                if (hit != null) return hit;
            } catch (Exception ignored) {}
        }
        String ad = cfg.getAllDebridKey();
        if (!ad.isEmpty()) {
            try {
                Resolved hit = resolveAllDebrid(magnet, ad);
                if (hit != null) return hit;
            } catch (Exception ignored) {}
        }
        String tb = cfg.getTorBoxKey();
        if (!tb.isEmpty()) {
            try {
                Resolved hit = resolveTorBox(magnet, tb, fileIdx);
                if (hit != null) return hit;
            } catch (Exception ignored) {}
        }
        return null;
    }

    private static Resolved resolveRealDebrid(String magnet, String key, int fileIdx) throws Exception {
        String auth = "Bearer " + key;
        JSONObject add = jsonReq("https://api.real-debrid.com/rest/1.0/torrents/addMagnet",
                "POST", auth, "magnet=" + URLEncoder.encode(magnet, "UTF-8"));
        String tid = add != null ? add.optString("id", "") : "";
        if (tid.isEmpty()) return null;

        for (int i = 0; i < 6; i++) {
            JSONObject info = jsonReq("https://api.real-debrid.com/rest/1.0/torrents/info/"
                    + URLEncoder.encode(tid, "UTF-8"), "GET", auth, null);
            if (info == null) break;
            String st = info.optString("status", "");
            if ("waiting_files_selection".equals(st)) {
                JSONArray files = info.optJSONArray("files");
                String selId = "all";
                if (files != null && files.length() > 0) {
                    if (fileIdx >= 0 && fileIdx < files.length()) {
                        selId = String.valueOf(files.getJSONObject(fileIdx).optInt("id", 1));
                    } else {
                        long bestSz = -1;
                        int bestId = -1;
                        for (int j = 0; j < files.length(); j++) {
                            JSONObject f = files.optJSONObject(j);
                            if (f == null) continue;
                            String fp = f.optString("path", "");
                            if (fp.matches("(?i).*\\.(?:mp4|mkv|webm|m4v|avi|mov|ts)$")) {
                                long sz = f.optLong("bytes", 0L);
                                if (sz > bestSz) { bestSz = sz; bestId = f.optInt("id", -1); }
                            }
                        }
                        if (bestId >= 0) selId = String.valueOf(bestId);
                    }
                }
                jsonReq("https://api.real-debrid.com/rest/1.0/torrents/selectFiles/"
                        + URLEncoder.encode(tid, "UTF-8"), "POST", auth, "files=" + URLEncoder.encode(selId, "UTF-8"));
            } else if ("downloaded".equals(st)) {
                JSONArray links = info.optJSONArray("links");
                if (links != null && links.length() > 0) {
                    JSONObject un = jsonReq("https://api.real-debrid.com/rest/1.0/unrestrict/link",
                            "POST", auth, "link=" + URLEncoder.encode(links.optString(0, ""), "UTF-8"));
                    if (un != null && !un.optString("download", "").isEmpty()) {
                        return new Resolved("Real-Debrid", un.optString("download"),
                                un.optString("mimeType", "video/mp4"),
                                un.optString("filename", "stream.mp4"),
                                un.optLong("filesize", 0L));
                    }
                }
                break;
            } else if (st.matches("(?i).*(?:error|dead|virus|compress).*")) {
                break;
            }
            Thread.sleep(750L);
        }
        return null;
    }

    private static Resolved resolveAllDebrid(String magnet, String key) throws Exception {
        String ek = URLEncoder.encode(key, "UTF-8");
        JSONObject up = jsonReq("https://api.alldebrid.com/v4/magnet/upload?agent=SuperBox&apikey=" + ek
                + "&magnets[]=" + URLEncoder.encode(magnet, "UTF-8"), "GET", null, null);
        JSONArray mags = (up != null && up.optJSONObject("data") != null)
                ? up.optJSONObject("data").optJSONArray("magnets") : null;
        if (mags == null || mags.length() == 0) return null;
        String mid = mags.getJSONObject(0).optString("id", "");
        if (mid.isEmpty()) return null;

        for (int i = 0; i < 6; i++) {
            JSONObject st = jsonReq("https://api.alldebrid.com/v4/magnet/status?agent=SuperBox&apikey=" + ek
                    + "&id=" + URLEncoder.encode(mid, "UTF-8"), "GET", null, null);
            JSONObject data = (st != null && st.optJSONObject("data") != null)
                    ? st.optJSONObject("data").optJSONObject("magnets") : null;
            if (data != null && data.optInt("statusCode", 0) == 4) {
                JSONArray links = data.optJSONArray("links");
                if (links != null && links.length() > 0) {
                    JSONObject pick = links.getJSONObject(0);
                    long bestSz = -1;
                    for (int j = 0; j < links.length(); j++) {
                        JSONObject l = links.optJSONObject(j);
                        if (l == null) continue;
                        if (l.optString("filename", "").matches("(?i).*\\.(?:mp4|mkv|webm|m4v|avi|mov|ts)$")
                                && l.optLong("size", 0L) > bestSz) {
                            bestSz = l.optLong("size", 0L);
                            pick = l;
                        }
                    }
                    JSONObject un = jsonReq("https://api.alldebrid.com/v4/link/unlock?agent=SuperBox&apikey=" + ek
                            + "&link=" + URLEncoder.encode(pick.optString("link", ""), "UTF-8"), "GET", null, null);
                    JSONObject udata = un != null ? un.optJSONObject("data") : null;
                    if (udata != null && !udata.optString("link", "").isEmpty()) {
                        return new Resolved("AllDebrid", udata.optString("link"), "video/mp4",
                                udata.optString("filename", pick.optString("filename", "stream.mp4")),
                                udata.optLong("filesize", pick.optLong("size", 0L)));
                    }
                }
                break;
            } else if (data != null && data.optInt("statusCode", 0) > 4) {
                break;
            }
            Thread.sleep(750L);
        }
        return null;
    }

    private static Resolved resolveTorBox(String magnet, String key, int fileIdx) throws Exception {
        String auth = "Bearer " + key;
        JSONObject created = jsonReq("https://api.torbox.app/v1/api/torrents/createtorrent",
                "POST", auth, "magnet=" + URLEncoder.encode(magnet, "UTF-8"));
        String tid = (created != null && created.optJSONObject("data") != null)
                ? created.optJSONObject("data").optString("torrent_id", "") : "";
        if (tid.isEmpty()) return null;

        for (int i = 0; i < 5; i++) {
            JSONObject list = jsonReq("https://api.torbox.app/v1/api/torrents/mylist?id="
                    + URLEncoder.encode(tid, "UTF-8"), "GET", auth, null);
            JSONObject item = list != null ? list.optJSONObject("data") : null;
            if (item != null && item.optBoolean("download_present", false)) {
                JSONArray files = item.optJSONArray("files");
                if (files != null && files.length() > 0) {
                    JSONObject pick = (fileIdx >= 0 && fileIdx < files.length()) ? files.getJSONObject(fileIdx) : files.getJSONObject(0);
                    if (fileIdx < 0) {
                        long bestSz = -1;
                        for (int j = 0; j < files.length(); j++) {
                            JSONObject f = files.optJSONObject(j);
                            if (f == null) continue;
                            String fn = f.optString("short_name", f.optString("name", ""));
                            if (fn.matches("(?i).*\\.(?:mp4|mkv|webm|m4v|avi|mov|ts)$") && f.optLong("size", 0L) > bestSz) {
                                bestSz = f.optLong("size", 0L);
                                pick = f;
                            }
                        }
                    }
                    JSONObject dl = jsonReq("https://api.torbox.app/v1/api/torrents/requestdl?token="
                            + URLEncoder.encode(key, "UTF-8")
                            + "&torrent_id=" + URLEncoder.encode(tid, "UTF-8")
                            + "&file_id=" + URLEncoder.encode(pick.optString("id", ""), "UTF-8"), "GET", null, null);
                    if (dl != null && !dl.optString("data", "").isEmpty()) {
                        return new Resolved("TorBox", dl.optString("data"), "video/mp4",
                                pick.optString("short_name", pick.optString("name", "stream.mp4")),
                                pick.optLong("size", 0L));
                    }
                }
                break;
            }
            Thread.sleep(750L);
        }
        return null;
    }

    private static JSONObject jsonReq(String urlStr, String method, String authHeader, String formBody) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(8000);
        c.setRequestMethod(method);
        c.setRequestProperty("Accept", "application/json");
        if (authHeader != null && !authHeader.isEmpty()) c.setRequestProperty("Authorization", authHeader);
        if (formBody != null) {
            c.setDoOutput(true);
            byte[] raw = formBody.getBytes(StandardCharsets.UTF_8);
            c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            c.setFixedLengthStreamingMode(raw.length);
            try (OutputStream os = c.getOutputStream()) { os.write(raw); }
        }
        int code = c.getResponseCode();
        InputStream in = code >= 200 && code < 400 ? c.getInputStream() : c.getErrorStream();
        if (in == null) return null;
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        try { return new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8)); } catch (Exception e) { return null; }
    }
}
