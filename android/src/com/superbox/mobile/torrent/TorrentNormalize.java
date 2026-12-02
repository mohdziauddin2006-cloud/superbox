package com.superbox.mobile.torrent;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Shared torrent infohash, size, quality, codec, episode normalizer and
 * sequel-filtering ranker matching desktop/torrent/normalize.js + rank.js.
 */
public final class TorrentNormalize {

    public static final String[] DEFAULT_TRACKERS = new String[]{
            "udp://tracker.opentrackr.org:1337/announce",
            "udp://open.stealth.si:80/announce",
            "udp://tracker.torrent.eu.org:451/announce",
            "udp://exodus.desync.com:6969/announce",
            "udp://open.demonii.com:1337/announce",
            "udp://tracker.bittor.pw:1337/announce",
            "udp://tracker.moeking.me:6969/announce",
            "https://tracker.tamersunion.org:443/announce"
    };

    private static final String B32_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    private static final Pattern BTIH_RE = Pattern.compile("urn:btih:([a-zA-Z0-9]{32,40})", Pattern.CASE_INSENSITIVE);
    private static final Pattern IMDB_RE = Pattern.compile("\\b(tt\\d{7,9})\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern SIZE_RE = Pattern.compile("([\\d.,]+)\\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)", Pattern.CASE_INSENSITIVE);
    private static final Pattern EP_S_E = Pattern.compile("\\bS(\\d{1,2})[._\\-\\s]*E(\\d{1,4})\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern EP_X = Pattern.compile("\\b(\\d{1,2})x(\\d{1,4})\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern EP_WORD = Pattern.compile("\\bSeason[._\\-\\s]+(\\d{1,2})[._\\-\\s]+Episode[._\\-\\s]+(\\d{1,4})\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern EP_ONLY = Pattern.compile("(?:^|[\\s\\-])E(?:p(?:isode)?)?\\.?\\s*(\\d{1,4})(?:\\b|v\\d)", Pattern.CASE_INSENSITIVE);
    private static final Pattern EP_DASH = Pattern.compile("\\s-\\s(\\d{2,4})(?:\\s|\\[|\\(|v\\d|$)");
    private static final Pattern LOW_CAM_RE = Pattern.compile("\\b(?:cam|camrip|hdcam|ts|hdts|telesync|telecine|tc|scr|screener|workprint)\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern YEAR_RE = Pattern.compile("(?:^|[^0-9])((?:19|20)\\d{2})(?=[^0-9]|$)");
    private static final Pattern SEQUEL_NUM_RE = Pattern.compile("^(?:[2-9]|1[0-9]|ii|iii|iv|v|vi|vii|viii|ix|x)$");
    private static final Pattern PART_WORD_RE = Pattern.compile("^(?:part|pt|chapter|vol|volume)$");

    private TorrentNormalize() {}

    public static String base32ToHex(String b32) {
        if (b32 == null) return "";
        String clean = b32.toUpperCase(Locale.US).replaceAll("[^A-Z2-7]", "");
        if (clean.length() != 32) return "";
        StringBuilder bits = new StringBuilder(160);
        for (int i = 0; i < clean.length(); i++) {
            int idx = B32_ALPHA.indexOf(clean.charAt(i));
            if (idx < 0) return "";
            String b = Integer.toBinaryString(idx);
            for (int p = b.length(); p < 5; p++) bits.append('0');
            bits.append(b);
        }
        StringBuilder hex = new StringBuilder(40);
        for (int i = 0; i + 4 <= bits.length(); i += 4) {
            int v = Integer.parseInt(bits.substring(i, i + 4), 2);
            hex.append(Integer.toHexString(v));
        }
        return hex.length() == 40 ? hex.toString().toLowerCase(Locale.US) : "";
    }

    public static String normalizeInfohash(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.matches("(?i)^[0-9a-f]{40}$")) return s.toLowerCase(Locale.US);
        if (s.matches("(?i)^[a-z2-7]{32}$")) return base32ToHex(s);
        return "";
    }

    public static String extractHashFromMagnet(String magnet) {
        if (magnet == null) return "";
        Matcher m = BTIH_RE.matcher(magnet);
        return m.find() ? normalizeInfohash(m.group(1)) : "";
    }

    public static String buildMagnet(String infohash, String title, List<String> extraTrackers) {
        String hash = normalizeInfohash(infohash);
        if (hash.isEmpty()) return "";
        String dnRaw = (title == null || title.trim().isEmpty()) ? "SuperBox Stream" : title.trim();
        if (dnRaw.length() > 140) dnRaw = dnRaw.substring(0, 140);
        String dn;
        try { dn = URLEncoder.encode(dnRaw, "UTF-8").replace("+", "%20"); } catch (Exception e) { dn = "SuperBox"; }
        Set<String> trs = new LinkedHashSet<>();
        Collections.addAll(trs, DEFAULT_TRACKERS);
        if (extraTrackers != null) {
            for (String tr : extraTrackers) {
                if (tr != null) {
                    String s = tr.trim();
                    if (s.matches("(?i)^(?:udp|https?)://.*")) trs.add(s);
                }
            }
        }
        StringBuilder sb = new StringBuilder();
        sb.append("magnet:?xt=urn:btih:").append(hash).append("&dn=").append(dn);
        for (String tr : trs) {
            try {
                sb.append("&tr=").append(URLEncoder.encode(tr, "UTF-8"));
            } catch (Exception ignored) {}
        }
        return sb.toString();
    }

    public static long parseSizeBytes(Object val) {
        if (val == null) return 0L;
        if (val instanceof Number) {
            long v = ((Number) val).longValue();
            return v > 0 ? v : 0L;
        }
        String s = String.valueOf(val).trim();
        if (s.isEmpty()) return 0L;
        if (s.matches("^\\d+$")) {
            try { return Long.parseLong(s); } catch (Exception e) { return 0L; }
        }
        Matcher m = SIZE_RE.matcher(s);
        if (!m.find()) return 0L;
        double num = 0;
        try { num = Double.parseDouble(m.group(1).replace(",", "")); } catch (Exception ignored) {}
        String u = m.group(2).toLowerCase(Locale.US);
        double mul = 1.0;
        if ("kb".equals(u)) mul = 1e3;
        else if ("kib".equals(u)) mul = 1024.0;
        else if ("mb".equals(u)) mul = 1e6;
        else if ("mib".equals(u)) mul = 1048576.0;
        else if ("gb".equals(u)) mul = 1e9;
        else if ("gib".equals(u)) mul = 1073741824.0;
        else if ("tb".equals(u)) mul = 1e12;
        else if ("tib".equals(u)) mul = 1099511627776.0;
        return Math.round(num * mul);
    }

    public static String parseQuality(String title, String explicit) {
        String src = (explicit == null ? "" : explicit) + " " + (title == null ? "" : title);
        String low = src.toLowerCase(Locale.US);
        if (low.contains("2160p") || low.contains("4k") || low.contains("uhd")) return "2160p";
        if (low.contains("1080p") || low.contains("fhd") || low.matches(".*full\\s*hd.*")) return "1080p";
        if (low.contains("720p")) return "720p";
        if (low.contains("480p")) return "480p";
        if (low.contains("360p") || low.contains("dvdrip") || low.contains("xvid") || low.matches(".*\\bsd\\b.*")) return "SD";
        return "Unknown";
    }

    public static String parseCodec(String title) {
        String s = title == null ? "" : title;
        if (s.matches("(?i).*\\b(?:x265|h\\.?265|hevc)\\b.*")) return "HEVC";
        if (s.matches("(?i).*\\bav1\\b.*")) return "AV1";
        if (s.matches("(?i).*\\b(?:x264|h\\.?264|avc)\\b.*")) return "H.264";
        if (s.matches("(?i).*\\bxvid\\b.*")) return "XviD";
        return "";
    }

    public static String extractImdbId(String text) {
        if (text == null) return "";
        Matcher m = IMDB_RE.matcher(text);
        return m.find() ? m.group(1).toLowerCase(Locale.US) : "";
    }

    public static int[] parseEpisodeInfo(String title) {
        int[] out = new int[]{-1, -1};
        if (title == null) return out;
        Matcher m = EP_S_E.matcher(title);
        if (m.find()) { out[0] = parseInt(m.group(1), -1); out[1] = parseInt(m.group(2), -1); return out; }
        m = EP_X.matcher(title);
        if (m.find()) { out[0] = parseInt(m.group(1), -1); out[1] = parseInt(m.group(2), -1); return out; }
        m = EP_WORD.matcher(title);
        if (m.find()) { out[0] = parseInt(m.group(1), -1); out[1] = parseInt(m.group(2), -1); return out; }
        m = EP_ONLY.matcher(title);
        if (m.find()) { out[1] = parseInt(m.group(1), -1); return out; }
        m = EP_DASH.matcher(title);
        if (m.find()) { out[1] = parseInt(m.group(1), -1); return out; }
        return out;
    }

    private static int parseInt(String s, int def) {
        try { return Integer.parseInt(s.trim()); } catch (Exception e) { return def; }
    }

    public static JSONObject normalizeResult(String infohash, String title, String magnet,
                                             long sizeBytes, int seeders, int leechers,
                                             String quality, String codec, String source,
                                             String imdbId, Integer season, Integer episode,
                                             Integer fileIdx, String torrentUrl, List<String> trackers) {
        String cleanTitle = title == null ? "" : title.replaceAll("\\s+", " ").trim();
        if (cleanTitle.isEmpty()) return null;
        String ih = normalizeInfohash(infohash);
        if (ih.isEmpty() && magnet != null) ih = extractHashFromMagnet(magnet);
        if (ih.isEmpty() || "0000000000000000000000000000000000000000".equals(ih)) return null;

        String mag = buildMagnet(ih, cleanTitle, trackers);
        if (mag.isEmpty() && magnet != null) mag = magnet;
        int[] ep = parseEpisodeInfo(cleanTitle);
        int se = season != null ? season : ep[0];
        int epn = episode != null ? episode : ep[1];

        JSONObject o = new JSONObject();
        try {
            o.put("infohash", ih);
            o.put("title", cleanTitle);
            o.put("magnet", mag);
            o.put("sizeBytes", Math.max(0L, sizeBytes));
            o.put("seeders", Math.max(0, seeders));
            o.put("leechers", Math.max(0, leechers));
            o.put("quality", parseQuality(cleanTitle, quality));
            o.put("codec", (codec != null && !codec.isEmpty()) ? codec : parseCodec(cleanTitle));
            o.put("source", (source != null && !source.isEmpty()) ? source : "Unknown");
            String im = extractImdbId(imdbId);
            if (im.isEmpty()) im = extractImdbId(cleanTitle);
            o.put("imdbId", im);
            o.put("season", se >= 0 ? se : JSONObject.NULL);
            o.put("episode", epn >= 0 ? epn : JSONObject.NULL);
            o.put("fileIdx", (fileIdx != null && fileIdx >= 0) ? fileIdx : JSONObject.NULL);
            o.put("torrentUrl", torrentUrl == null ? "" : torrentUrl);
        } catch (Exception ignored) {}
        return o;
    }

    // ---------------------------------------------------------------- ranking

    private static int qualityWeight(String q) {
        if ("2160p".equals(q)) return 45;
        if ("1080p".equals(q)) return 38;
        if ("720p".equals(q)) return 24;
        if ("480p".equals(q)) return 10;
        if ("SD".equals(q)) return 4;
        return 0;
    }

    private static int qualityOrder(String q) {
        if ("2160p".equals(q)) return 4;
        if ("1080p".equals(q)) return 3;
        if ("720p".equals(q)) return 2;
        if ("480p".equals(q)) return 1;
        return 0;
    }

    private static int sourceTrust(String src) {
        if ("Torrentio".equals(src)) return 22;
        if ("YTS".equals(src) || "EZTV".equals(src) || "Nyaa".equals(src)) return 20;
        if ("Archive.org".equals(src) || "Torznab".equals(src)) return 18;
        if ("Torrents-CSV".equals(src)) return 15;
        if ("Knaben".equals(src)) return 14;
        if ("ApiBay".equals(src)) return 13;
        if ("Bitsearch".equals(src)) return 10;
        return 8;
    }

    private static List<String> normTokens(String s) {
        String clean = (s == null ? "" : s).toLowerCase(Locale.US).replaceAll("[^a-z0-9]+", " ").trim();
        List<String> out = new ArrayList<>();
        if (clean.isEmpty()) return out;
        for (String p : clean.split("\\s+")) {
            if (!p.isEmpty()) out.add(p);
        }
        return out;
    }

    public static boolean isSequelMismatch(String query, String itemTitle) {
        if (query == null || query.isEmpty() || itemTitle == null || itemTitle.isEmpty()) return false;
        String cleanQ = query.replaceAll("\\b(?:19|20)\\d{2}\\b", " ").trim();
        if (cleanQ.isEmpty()) return false;
        List<String> qToks = normTokens(cleanQ);
        if (qToks.isEmpty()) return false;
        String last = qToks.get(qToks.size() - 1);
        if (SEQUEL_NUM_RE.matcher(last).matches()) return false;
        if (qToks.size() >= 2 && PART_WORD_RE.matcher(qToks.get(qToks.size() - 2)).matches()
                && last.matches("^(?:[1-9]|1[0-9]|i|ii|iii|iv|v|vi|vii|viii|ix|x)$")) {
            return false;
        }
        List<String> tToks = normTokens(itemTitle);
        if (tToks.size() <= qToks.size()) return false;
        for (int i = 0; i <= tToks.size() - qToks.size(); i++) {
            boolean match = true;
            for (int j = 0; j < qToks.size(); j++) {
                if (!tToks.get(i + j).equals(qToks.get(j))) { match = false; break; }
            }
            if (!match) continue;
            String next = tToks.get(i + qToks.size());
            String next2 = (i + qToks.size() + 1 < tToks.size()) ? tToks.get(i + qToks.size() + 1) : null;
            if (SEQUEL_NUM_RE.matcher(next).matches()) {
                if (("5".equals(next) || "7".equals(next)) && "1".equals(next2)) continue;
                if ("2".equals(next) && "0".equals(next2)) continue;
                return true;
            }
            if (PART_WORD_RE.matcher(next).matches() && next2 != null && SEQUEL_NUM_RE.matcher(next2).matches()) {
                return true;
            }
        }
        return false;
    }

    public static List<JSONObject> rankResults(List<JSONObject> rawItems, String type, String query,
                                               int targetYear, int season, int episode,
                                               String sortMode, int limit) {
        Map<String, JSONObject> byHash = new LinkedHashMap<>();
        for (JSONObject it : rawItems) {
            if (it == null) continue;
            String ih = it.optString("infohash", "").toLowerCase(Locale.US);
            if (ih.isEmpty()) continue;
            JSONObject prev = byHash.get(ih);
            if (prev == null || it.optInt("seeders", 0) > prev.optInt("seeders", 0)) {
                byHash.put(ih, it);
            }
        }

        final boolean isMovie = "movie".equals(type);
        final List<Ranked> scored = new ArrayList<>();
        boolean anyExactClean = false;
        boolean anyNonSequel = false;

        for (JSONObject it : byHash.values()) {
            String title = it.optString("title", "");
            boolean seqMis = isMovie && query != null && !query.isEmpty() && isSequelMismatch(query, title);
            boolean yearMis = false;
            int yearDelta = -1;
            if (isMovie && targetYear >= 1900 && targetYear <= 2099) {
                Matcher ym = YEAR_RE.matcher(title);
                int best = Integer.MAX_VALUE;
                while (ym.find()) {
                    int y = parseInt(ym.group(1), 0);
                    if (y >= 1900 && y <= 2099) best = Math.min(best, Math.abs(y - targetYear));
                }
                if (best != Integer.MAX_VALUE) {
                    yearDelta = best;
                    if (best > 1) yearMis = true;
                }
            }
            if (!seqMis && !yearMis) anyExactClean = true;
            if (!seqMis) anyNonSequel = true;

            double score = 0.0;
            int seeders = it.optInt("seeders", 0);
            long sizeBytes = it.optLong("sizeBytes", 0L);
            String quality = it.optString("quality", "Unknown");
            if (seeders > 0) score += 400.0 + Math.log10(seeders + 1.0) * 180.0 + Math.min(seeders, 5000) * 0.02;
            score += qualityWeight(quality);
            score += sourceTrust(it.optString("source", ""));
            if (isMovie && sizeBytes > 0 && sizeBytes < 300L * 1024L * 1024L) score -= 260.0;
            if (LOW_CAM_RE.matcher(title).find()) score -= 360.0;
            if (query != null && !query.isEmpty()) {
                String cleanQ = query.replaceAll("\\b(?:19|20)\\d{2}\\b", " ").trim();
                List<String> qToks = normTokens(cleanQ);
                String tLow = title.toLowerCase(Locale.US);
                int toks2 = 0, hits = 0;
                for (String tk : qToks) {
                    if (tk.length() < 2) continue;
                    toks2++;
                    if (tLow.contains(tk)) hits++;
                }
                if (toks2 > 0) {
                    double ratio = (double) hits / toks2;
                    score += (ratio == 0.0) ? -180.0 : Math.round(ratio * 60.0);
                }
            }
            if (seqMis) score -= 900.0;
            if (yearMis) score -= 550.0;
            else if (yearDelta == 0) score += 140.0;
            else if (yearDelta == 1) score += 50.0;
            if (season >= 0 && episode >= 0) {
                int its = it.optInt("season", -1);
                int ite = it.optInt("episode", -1);
                if (its == season && ite == episode) score += 90.0;
                else if (its >= 0 && ite >= 0 && (its != season || ite != episode)) score -= 160.0;
            }
            scored.add(new Ranked(it, score, seqMis, yearMis));
        }

        final boolean fExact = anyExactClean;
        final boolean fNonSeq = anyNonSequel;
        final String sm = sortMode == null ? "seeders" : sortMode;
        Collections.sort(scored, new Comparator<Ranked>() {
            @Override
            public int compare(Ranked a, Ranked b) {
                if (fExact) {
                    int ac = (!a.seqMis && !a.yearMis) ? 0 : 1;
                    int bc = (!b.seqMis && !b.yearMis) ? 0 : 1;
                    if (ac != bc) return Integer.compare(ac, bc);
                } else if (fNonSeq) {
                    int ac = a.seqMis ? 1 : 0;
                    int bc = b.seqMis ? 1 : 0;
                    if (ac != bc) return Integer.compare(ac, bc);
                }
                if ("quality".equals(sm)) {
                    int qd = qualityOrder(b.item.optString("quality", "")) - qualityOrder(a.item.optString("quality", ""));
                    if (qd != 0) return qd;
                    return Integer.compare(b.item.optInt("seeders", 0), a.item.optInt("seeders", 0));
                } else if ("size".equals(sm)) {
                    int sd = Long.compare(b.item.optLong("sizeBytes", 0L), a.item.optLong("sizeBytes", 0L));
                    if (sd != 0) return sd;
                    return Integer.compare(b.item.optInt("seeders", 0), a.item.optInt("seeders", 0));
                }
                if (Math.abs(b.score - a.score) > 0.001) return Double.compare(b.score, a.score);
                return Integer.compare(b.item.optInt("seeders", 0), a.item.optInt("seeders", 0));
            }
        });

        int cap = Math.max(1, Math.min(100, limit));
        List<JSONObject> out = new ArrayList<>(Math.min(cap, scored.size()));
        for (int i = 0; i < scored.size() && i < cap; i++) out.add(scored.get(i).item);
        return out;
    }

    private static final class Ranked {
        final JSONObject item;
        final double score;
        final boolean seqMis;
        final boolean yearMis;

        Ranked(JSONObject item, double score, boolean seqMis, boolean yearMis) {
            this.item = item;
            this.score = score;
            this.seqMis = seqMis;
            this.yearMis = yearMis;
        }
    }
}
