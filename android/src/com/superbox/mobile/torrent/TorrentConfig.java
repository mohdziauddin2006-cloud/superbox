package com.superbox.mobile.torrent;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Local config store for optional Debrid & Torznab settings.
 * Keys remain strictly on-device and are redacted in getPublicSummary().
 */
public final class TorrentConfig {

    private final File file;
    private final Object lock = new Object();

    private String realDebridKey = "";
    private String allDebridKey = "";
    private String torBoxKey = "";
    private String torznabUrl = "";
    private String torznabKey = "";

    public TorrentConfig(Context ctx) {
        File dir = ctx.getApplicationContext().getFilesDir();
        this.file = new File(dir, "superbox-v2-config.json");
        load();
    }

    private void load() {
        synchronized (lock) {
            if (!file.isFile()) return;
            try (FileInputStream in = new FileInputStream(file)) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                JSONObject raw = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
                JSONObject d = raw.optJSONObject("debrid");
                if (d == null) d = new JSONObject();
                JSONObject tz = raw.optJSONObject("torznab");
                if (tz == null) tz = new JSONObject();
                realDebridKey = d.optString("realDebridKey", "").trim();
                allDebridKey = d.optString("allDebridKey", "").trim();
                torBoxKey = d.optString("torBoxKey", "").trim();
                torznabUrl = tz.optString("url", "").trim().replaceAll("/+$", "");
                torznabKey = tz.optString("apiKey", "").trim();
            } catch (Exception ignored) {}
        }
    }

    private void save() {
        synchronized (lock) {
            try {
                File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
                JSONObject d = new JSONObject()
                        .put("realDebridKey", realDebridKey)
                        .put("allDebridKey", allDebridKey)
                        .put("torBoxKey", torBoxKey);
                JSONObject tz = new JSONObject()
                        .put("url", torznabUrl)
                        .put("apiKey", torznabKey);
                JSONObject root = new JSONObject().put("debrid", d).put("torznab", tz);
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(root.toString(2).getBytes(StandardCharsets.UTF_8));
                    out.flush();
                }
                if (file.exists()) file.delete();
                tmp.renameTo(file);
            } catch (Exception ignored) {}
        }
    }

    public JSONObject getPublicSummary() {
        synchronized (lock) {
            JSONObject o = new JSONObject();
            try {
                o.put("realDebridConfigured", !realDebridKey.isEmpty());
                o.put("allDebridConfigured", !allDebridKey.isEmpty());
                o.put("torBoxConfigured", !torBoxKey.isEmpty());
                o.put("torznabConfigured", !torznabUrl.isEmpty() && !torznabKey.isEmpty());
                o.put("torznabUrl", torznabUrl);
            } catch (Exception ignored) {}
            return o;
        }
    }

    public JSONObject updateConfig(JSONObject patch) {
        synchronized (lock) {
            if (patch != null) {
                JSONObject d = patch.optJSONObject("debrid");
                if (d == null) d = patch;
                if (d.has("realDebridKey")) realDebridKey = d.optString("realDebridKey", "").trim();
                if (d.has("allDebridKey")) allDebridKey = d.optString("allDebridKey", "").trim();
                if (d.has("torBoxKey")) torBoxKey = d.optString("torBoxKey", "").trim();

                JSONObject tz = patch.optJSONObject("torznab");
                if (tz == null) tz = patch;
                if (tz.has("torznabUrl") || tz.has("url")) {
                    String rawUrl = (tz.has("torznabUrl") ? tz.optString("torznabUrl", "") : tz.optString("url", ""))
                            .trim().replaceAll("/+$", "");
                    torznabUrl = rawUrl.matches("(?i)^https?://.*") ? rawUrl : "";
                }
                if (tz.has("torznabApiKey") || tz.has("torznabKey") || tz.has("apiKey")) {
                    String rawKey = tz.has("torznabApiKey") ? tz.optString("torznabApiKey", "")
                            : (tz.has("torznabKey") ? tz.optString("torznabKey", "") : tz.optString("apiKey", ""));
                    torznabKey = rawKey.trim();
                }
                save();
            }
            return getPublicSummary();
        }
    }

    public String getRealDebridKey() { synchronized (lock) { return realDebridKey; } }
    public String getAllDebridKey() { synchronized (lock) { return allDebridKey; } }
    public String getTorBoxKey() { synchronized (lock) { return torBoxKey; } }
    public String getTorznabUrl() { synchronized (lock) { return torznabUrl; } }
    public String getTorznabKey() { synchronized (lock) { return torznabKey; } }
}
