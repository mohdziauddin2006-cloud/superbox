package com.superbox.mobile;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.util.Base64;
import android.util.Rational;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

public class MainActivity extends Activity {

    private FrameLayout root;
    private WebView web;
    private LocalServer server;
    private VpnManager vpn;
    private volatile int localPort = 0;
    private volatile boolean updateDownloading = false;
    private volatile File pendingInstall = null;
    private volatile boolean backgroundAudio = false;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private TextView splash;
    private FrameLayout webOverlay;
    private WebView overlayWeb;
    private String[] overlayUrls = new String[0];
    private int overlayIndex = 0;
    private long overlayStepAt = 0L;
    private boolean overlayStalled = false;
    private final android.os.Handler overlayHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private Runnable overlayWatch;
    /* Hentai.tv: nhplayer mints a short-lived signed r2 URL only after its
       fingerprint/PoW challenge (~20s). A tiny offscreen WebView runs that
       challenge and the request interceptor hands the signed URL to the app. */
    private WebView probeWeb;
    private Runnable probeWatch;
    private volatile boolean booksVerifyActive = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().setStatusBarColor(Color.parseColor("#060812"));
        getWindow().setNavigationBarColor(Color.parseColor("#060812"));
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#060812"));

        splash = new TextView(this);
        splash.setText("SUPERBOX");
        splash.setTextColor(Color.parseColor("#F5C518"));
        splash.setTextSize(26f);
        splash.setLetterSpacing(0.18f);
        splash.setGravity(android.view.Gravity.CENTER);
        splash.setBackgroundColor(Color.parseColor("#060812"));
        root.addView(splash, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        web = new WebView(this);
        web.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        web.setBackgroundColor(Color.parseColor("#060812"));
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setGeolocationEnabled(false);
        s.setSaveFormData(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            s.setSafeBrowsingEnabled(true);
        }
        boolean debuggable;
        try {
            debuggable = (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        } catch (Exception e) {
            debuggable = false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            WebView.setWebContentsDebuggingEnabled(debuggable);
        }

        web.addJavascriptInterface(new Bridge(), "SBAndroid");

        /* WebView traffic (source browsers, reader images) must ride the same
           tunnel as the bridge. API 26+ exposes a per-app proxy override. */
        installWebViewProxy();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u == null) return false;
                String s = u.toString();
                if ("127.0.0.1".equals(u.getHost())) return false;
                if (s.startsWith("http://") || s.startsWith("https://")) {
                    /* Keep source pages inside the app so the WebView proxy
                       (the Shield tunnel) still covers them. */
                    openWebView(s, "SuperBox");
                    return true;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (splash != null) {
                    splash.animate().alpha(0f).setDuration(280).withEndAction(new Runnable() {
                        @Override public void run() {
                            if (splash != null && splash.getParent() != null) {
                                root.removeView(splash);
                            }
                            splash = null;
                        }
                    }).start();
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                web.setVisibility(View.GONE);
                root.addView(customView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                applyImmersive(true);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                if (customView == null) return;
                root.removeView(customView);
                customView = null;
                web.setVisibility(View.VISIBLE);
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }
                applyImmersive(false);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            }
        });

        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    vpn = new VpnManager(getApplicationContext());
                    vpn.startAsync("auto");
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            overlayHandler.removeCallbacks(proxySync);
                            overlayHandler.post(proxySync);
                        }
                    });
                    server = new LocalServer(getApplicationContext(), vpn);
                    server.setEmbedExtractor(new LocalServer.EmbedExtractor() {
                        @Override
                        public JSONObject extract(String url, String referer, int timeoutMs) {
                            return extractStreamFromEmbed(url, referer, timeoutMs);
                        }
                    });
                    server.setBooksVerifyLauncher(new BooksBridge.VerifyLauncher() {
                        @Override
                        public JSONObject verify(String sourceId, String verifyUrl) {
                            return openBookVerifyWebView(sourceId, verifyUrl);
                        }
                    });
                    final int port = server.start();
                    localPort = port;
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            web.loadUrl("http://127.0.0.1:" + port + "/index.html");
                        }
                    });
                } catch (final Exception e) {
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (splash != null) {
                                splash.setText("SuperBox could not start\n" + e.getMessage());
                                splash.setTextSize(15f);
                                splash.setLetterSpacing(0f);
                            }
                        }
                    });
                }
            }
        }, "superbox-server-start").start();
    }

    /* Full-screen in-app browser used only for sources that refuse to expose
       a raw media file (provider embeds, some custom-library pages). It keeps
       the viewer inside SuperBox instead of handing off to an external app. */
    private String webProxyKey = "";

    /* The WebView must ride the same exit as the bridge. WARP uses the local
       proxy port; a pinned country uses the verified HTTP relay itself, so a
       source page opened in the WebView does not silently fall back to the
       host ISP or to anycast WARP. */
    private void installWebViewProxy() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        String target = VpnManager.HOST + ":" + VpnManager.PORT;
        if (vpn != null && vpn.isRelayOn() && localPort > 0) {
            /* A regional relay can be SOCKS5, which WebView cannot speak. The
               app server exposes a local CONNECT tunnel that opens through
               the relay, so WebView still leaves from the verified country. */
            target = "127.0.0.1:" + localPort;
        }
        if (target.equals(webProxyKey)) return;
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                android.util.Log.w("SuperBoxShield", "WebView proxy override not supported");
                return;
            }
            ProxyConfig.Builder pb = new ProxyConfig.Builder()
                    .addProxyRule(target)
                    .addBypassRule("127.0.0.1")
                    .addBypassRule("localhost")
                    .addBypassRule("<local>")
                    .addBypassRule("image.tmdb.org");
            String[] bypassHosts = new String[] {
                "hakunaymatata.com", "1hanime.com", "aoneroom.com", "archive.org",
                "googlevideo.com", "ytimg.com", "youtube.com", "youtube-nocookie.com",
                "vidfast.pro", "vidfast.vc", "goldenkite.top", "mintblade.top",
                "vidlink.pro", "videasy.net", "videasy.to",
                "vidsrc.pm", "vidsrc.to", "vidsrc.mov", "vidsrc.cc",
                "vidprime.top", "flixcdn.cyou", "fcxmb.com",
                "vidcore.org", "embedwave.cc", "vixsrc.to",
                "boldmaal.com", "eporner.com", "twinrdengine.com"
            };
            for (String bh : bypassHosts) {
                pb.addBypassRule(bh).addBypassRule("*." + bh);
            }
            ProxyConfig cfg = pb.build();
            final ExecutorService ex = Executors.newSingleThreadExecutor();
            ProxyController.getInstance().setProxyOverride(cfg, ex, new Runnable() {
                @Override public void run() { ex.shutdown(); }
            });
            webProxyKey = target;
        } catch (Throwable e) {
            android.util.Log.w("SuperBoxShield",
                    "WebView proxy override unavailable: " + e.getMessage());
        }
    }

    /* Manual OFF must also unhook the WebView: its per-app proxy override
       points at the tunnel port. Clearing it lets source pages and reader
       images load directly until the user reconnects. */
    private void clearWebViewProxy() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (webProxyKey.isEmpty()) return;
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return;
            final ExecutorService ex = Executors.newSingleThreadExecutor();
            ProxyController.getInstance().clearProxyOverride(ex, new Runnable() {
                @Override public void run() { ex.shutdown(); }
            });
            webProxyKey = "";
        } catch (Throwable e) {
            android.util.Log.w("SuperBoxShield",
                    "WebView proxy clear failed: " + e.getMessage());
        }
    }

    private final Runnable proxySync = new Runnable() {
        @Override public void run() {
            if (vpn != null && !booksVerifyActive) {
                boolean ready = !vpn.isBypassed() && (vpn.isOn() || vpn.isTunnelPortOpen() || vpn.isRelayOn());
                if (!ready) clearWebViewProxy();
                else installWebViewProxy();
            }
            overlayHandler.postDelayed(this, 1800L);
        }
    };

    private void openWebView(final String url, final String title) {
        openWebLadder(new String[]{url}, title);
    }

    /* ---------------------------------------------------- Hentai.tv probe */
    /* The r2 CDN rejects a bare mp4 (403) and only honours the `?verify=`
       token that nhplayer's player.php mints after its anti-bot challenge.
       Keep the challenge off the main screen: a 1x1 WebView loads player.php,
       the interceptor catches the signed media request, the body is answered
       empty (nothing is downloaded twice) and the URL is handed to the app's
       native player, which streams it through /stream. */
    private void startHtvProbe(final String playerUrl) {
        if (playerUrl == null || playerUrl.isEmpty()) return;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                stopHtvProbe();
                final WebView wv = new WebView(MainActivity.this);
                WebSettings ws = wv.getSettings();
                ws.setJavaScriptEnabled(true);
                ws.setDomStorageEnabled(true);
                ws.setDatabaseEnabled(true);
                ws.setMediaPlaybackRequiresUserGesture(false);
                ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                ws.setJavaScriptCanOpenWindowsAutomatically(false);
                ws.setSupportMultipleWindows(false);
                ws.setCacheMode(WebSettings.LOAD_DEFAULT);
                /* nhplayer's challenge rejects WebView client hints. A normal
                   Chrome UA (no "; wv", no "Version/4.0") passes it, so the
                   probe presents one while keeping the real engine underneath. */
                try {
                    String ua = ws.getUserAgentString();
                    if (ua != null) {
                        ua = ua.replace("; wv", "").replace("Version/4.0 ", "");
                        ws.setUserAgentString(ua);
                    }
                } catch (Exception ignored) {
                }
                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        try {
                            Uri u = request == null ? null : request.getUrl();
                            if (u != null) {
                                String h = u.getHost();
                                String s = u.toString();
                                if (h != null && (h.equals("1hanime.com") || h.endsWith(".1hanime.com"))
                                        && s.contains("verify=") && s.matches("(?i).*\\.(mp4|m3u8).*")) {
                                    deliverSigned(s);
                                    return new WebResourceResponse("video/mp4", null, 200, "OK",
                                            Collections.singletonMap("Content-Length", "0"),
                                            new java.io.ByteArrayInputStream(new byte[0]));
                                }
                            }
                        } catch (Exception ignored) {
                        }
                        return null;
                    }
                });
                probeWeb = wv;
                FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
                lp.leftMargin = -2;
                lp.topMargin = -2;
                wv.setAlpha(0f);
                root.addView(wv, lp);
                probeWatch = new Runnable() {
                    @Override public void run() {
                        if (probeWeb == wv) stopHtvProbe();
                    }
                };
                overlayHandler.postDelayed(probeWatch, 75000L);
                /* The player may set <video>.src without issuing the request
                   (preload=none), so watch the DOM too instead of relying on
                   the interceptor alone. */
                final Runnable[] poll = new Runnable[1];
                poll[0] = new Runnable() {
                    private int n = 0;
                    @Override public void run() {
                        if (probeWeb != wv) return;
                        if (++n > 70) { stopHtvProbe(); return; }
                        try {
                            wv.evaluateJavascript("(function(){try{"
                                    + "var v=document.querySelector('video');"
                                    + "if(v&&(v.currentSrc||v.src))return v.currentSrc||v.src;"
                                    + "if(window.jwplayer){var p=window.jwplayer();"
                                    + "if(p&&p.getPlaylistItem)return p.getPlaylistItem().file||'';}"
                                    + "}catch(e){}return '';})()", new ValueCallback<String>() {
                                @Override public void onReceiveValue(String value) {
                                    String u = "";
                                    try {
                                        Object o = value == null ? null
                                                : new org.json.JSONTokener(value).nextValue();
                                        if (o instanceof String) u = (String) o;
                                    } catch (Exception ignored) {
                                    }
                                    if (u != null && u.matches("(?i)^https?://[^\\s]*1hanime[^\\s]*")) {
                                        deliverSigned(u);
                                        return;
                                    }
                                    if (probeWeb == wv) overlayHandler.postDelayed(poll[0], 1000L);
                                }
                            });
                        } catch (Exception e) {
                            if (probeWeb == wv) overlayHandler.postDelayed(poll[0], 1000L);
                        }
                    }
                };
                overlayHandler.postDelayed(poll[0], 1500L);
                try {
                    wv.loadUrl(playerUrl);
                } catch (Exception e) {
                    stopHtvProbe();
                }
            }
        });
    }

    private void deliverSigned(final String signed) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                stopHtvProbe();
                if (web == null) return;
                String js = "(function(){try{if(window.__SB_HTV_SIGNED)window.__SB_HTV_SIGNED("
                        + JSONObject.quote(signed) + ");}catch(e){}})()";
                try { web.evaluateJavascript(js, null); } catch (Exception ignored) {}
            }
        });
    }

    private void stopHtvProbe() {
        if (probeWatch != null) {
            try { overlayHandler.removeCallbacks(probeWatch); } catch (Exception ignored) {}
            probeWatch = null;
        }
        if (probeWeb != null) {
            try { root.removeView(probeWeb); } catch (Exception ignored) {}
            try { probeWeb.stopLoading(); } catch (Exception ignored) {}
            try { probeWeb.destroy(); } catch (Exception ignored) {}
            probeWeb = null;
        }
    }

    /**
     * Hidden muted offscreen 1x1 WebView stream extractor for JS-obfuscated embed URLs.
     * Captures live .m3u8/.mp4 URL + exact request headers (Referer, Origin, Cookie, User-Agent)
     * and destroys the offscreen WebView immediately upon capture or timeout.
     */
    private JSONObject extractStreamFromEmbed(final String embedUrl, final String referer, int timeoutMs) {
        if (embedUrl == null || (!embedUrl.startsWith("http://") && !embedUrl.startsWith("https://"))) {
            return null;
        }
        final int capMs = Math.max(4000, Math.min(18000, timeoutMs > 0 ? timeoutMs : 12000));
        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<JSONObject> resultRef = new AtomicReference<>(null);
        final AtomicBoolean finished = new AtomicBoolean(false);
        final AtomicReference<WebView> wvRef = new AtomicReference<>(null);
        final String[] uaHolder = new String[1];

        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    final WebView wv = new WebView(MainActivity.this);
                    wvRef.set(wv);
                    WebSettings ws = wv.getSettings();
                    ws.setJavaScriptEnabled(true);
                    ws.setDomStorageEnabled(true);
                    ws.setDatabaseEnabled(true);
                    ws.setMediaPlaybackRequiresUserGesture(false);
                    ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                    ws.setJavaScriptCanOpenWindowsAutomatically(false);
                    ws.setSupportMultipleWindows(false);
                    ws.setCacheMode(WebSettings.LOAD_DEFAULT);
                    try {
                        String ua = ws.getUserAgentString();
                        if (ua != null) {
                            ua = ua.replace("; wv", "").replace("Version/4.0 ", "");
                            ws.setUserAgentString(ua);
                            uaHolder[0] = ua;
                        }
                    } catch (Exception ignored) {}
                    CookieManager.getInstance().setAcceptCookie(true);
                    CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);

                    final Runnable cleanupUi = new Runnable() {
                        @Override public void run() {
                            WebView cur = wvRef.getAndSet(null);
                            if (cur != null) {
                                try { root.removeView(cur); } catch (Exception ignored) {}
                                try { cur.stopLoading(); } catch (Exception ignored) {}
                                try { cur.destroy(); } catch (Exception ignored) {}
                            }
                        }
                    };

                    final Runnable[] settleTick = new Runnable[1];
                    final AtomicReference<JSONObject> pendingBest = new AtomicReference<>(null);

                    final ValueCallback<JSONObject> finishCapture = new ValueCallback<JSONObject>() {
                        @Override public void onReceiveValue(JSONObject payload) {
                            if (!finished.compareAndSet(false, true)) return;
                            resultRef.set(payload);
                            latch.countDown();
                            runOnUiThread(cleanupUi);
                        }
                    };

                    wv.setWebViewClient(new WebViewClient() {
                        @Override
                        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                            try {
                                Uri u = request == null ? null : request.getUrl();
                                if (u == null) return null;
                                String s = u.toString();
                                String low = s.toLowerCase(Locale.US);
                                String clean = low.split("[?#]")[0];
                                if (!(s.startsWith("http://") || s.startsWith("https://"))) return null;
                                if (s.contains("127.0.0.1") || s.contains("localhost")) return null;
                                if (DownloadManager.isSegmentUrl(s, "", 0)) return null;
                                if (clean.endsWith(".vfm") || low.contains("/_protection/")) return null;
                                boolean isProxyHls = low.contains("/proxy") && (low.contains("m3u8") || low.contains("hls") || low.contains("index"));
                                if (!isProxyHls && clean.matches(".*\\.(?:ts|m4s|key|bin|vtt|srt|ass|jpg|jpeg|png|webp|gif|svg|css|js|woff2?|mpd)$")) {
                                    return null;
                                }
                                if (low.matches(".*(?:/notifications/|/custom-banner/|/banner/|/ads?/|/promo/|/(?:icon|ad|logo|thumb|preview)\\.(?:mp4|webm|m4v)).*")) {
                                    return null;
                                }
                                boolean isHls = clean.endsWith(".m3u8") || low.contains(".m3u8") || low.contains("mpegurl")
                                        || low.matches(".*[?&](?:type|format)=[^&]*(?:hls|m3u8).*")
                                        || clean.matches(".*/(?:master|playlist|manifest)(?:\\.txt)?$");
                                boolean isDirect = clean.matches(".*\\.(?:mp4|webm|m4v|mov|mkv)$");
                                if (!isHls && !isDirect) return null;

                                JSONObject out = new JSONObject();
                                out.put("url", s);
                                out.put("kind", isHls ? "hls" : "mp4");
                                JSONObject hdrs = new JSONObject();
                                Map<String, String> rh = request.getRequestHeaders();
                                String capRef = referer != null && !referer.isEmpty() ? referer : embedUrl;
                                String capOrig = "";
                                if (rh != null) {
                                    for (Map.Entry<String, String> e : rh.entrySet()) {
                                        if (e.getKey() == null || e.getValue() == null) continue;
                                        String lk = e.getKey().toLowerCase(Locale.US);
                                        if ("referer".equals(lk) && !e.getValue().isEmpty()) capRef = e.getValue();
                                        else if ("origin".equals(lk) && !e.getValue().isEmpty()) capOrig = e.getValue();
                                        else if ("user-agent".equals(lk) && !e.getValue().isEmpty()) hdrs.put("userAgent", e.getValue());
                                    }
                                }
                                if (capOrig.isEmpty() && capRef != null && !capRef.isEmpty()) {
                                    try {
                                        URL ru = new URL(capRef);
                                        int port = ru.getPort();
                                        capOrig = ru.getProtocol() + "://" + ru.getHost() + (port > 0 ? (":" + port) : "");
                                    } catch (Exception ignored) {}
                                }
                                if (capRef != null && !capRef.isEmpty()) hdrs.put("referer", capRef);
                                if (!capOrig.isEmpty()) hdrs.put("origin", capOrig);
                                if (!hdrs.has("userAgent") && uaHolder[0] != null) hdrs.put("userAgent", uaHolder[0]);
                                try {
                                    String ck = CookieManager.getInstance().getCookie(s);
                                    if (ck == null || ck.isEmpty()) ck = CookieManager.getInstance().getCookie(capRef);
                                    if (ck != null && !ck.isEmpty()) hdrs.put("cookie", ck);
                                } catch (Exception ignored) {}
                                out.put("headers", hdrs);
                                out.put("ref", capRef == null ? "" : capRef);

                                boolean isMaster = low.contains("master.m3u8") || (isHls && !low.contains("index-s") && !low.contains("index_s"));
                                if (isMaster || isDirect) {
                                    finishCapture.onReceiveValue(out);
                                } else {
                                    if (pendingBest.get() == null) pendingBest.set(out);
                                    if (settleTick[0] != null) overlayHandler.postDelayed(settleTick[0], 350L);
                                }
                            } catch (Exception ignored) {}
                            return null;
                        }
                    });

                    settleTick[0] = new Runnable() {
                        @Override public void run() {
                            JSONObject best = pendingBest.get();
                            if (best != null) finishCapture.onReceiveValue(best);
                        }
                    };

                    FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
                    lp.leftMargin = -2;
                    lp.topMargin = -2;
                    wv.setAlpha(0f);
                    root.addView(wv, lp);

                    final Runnable[] poll = new Runnable[1];
                    poll[0] = new Runnable() {
                        private int n = 0;
                        @Override public void run() {
                            if (finished.get() || wvRef.get() != wv) return;
                            if (++n > 14) return;
                            try {
                                wv.evaluateJavascript(
                                    "(function(){try{"
                                    + "var vs=document.querySelectorAll('video,audio');"
                                    + "for(var i=0;i<vs.length;i++){vs[i].muted=true;vs[i].volume=0;if(vs[i].paused&&vs[i].play)vs[i].play().catch(function(){});}"
                                    + "var sels=['.jw-icon-display','.plyr__control--overlaid','.vjs-big-play-button','[aria-label*=\\\"play\\\" i]','button[class*=\\\"play\\\" i]','.play-btn'];"
                                    + "for(var s=0;s<sels.length;s++){var b=document.querySelector(sels[s]);if(b&&b.click){try{b.click();}catch(e){}}}"
                                    + "var v=document.querySelector('video');if(v){var u=v.currentSrc||v.src||'';if(/^https?:\\/\\//i.test(u))return u;}"
                                    + "}catch(e){}return '';})()",
                                    new ValueCallback<String>() {
                                        @Override public void onReceiveValue(String value) {
                                            if (finished.get()) return;
                                            String u = "";
                                            try {
                                                Object o = value == null ? null : new org.json.JSONTokener(value).nextValue();
                                                if (o instanceof String) u = (String) o;
                                            } catch (Exception ignored) {}
                                            if (!u.isEmpty() && !u.toLowerCase(Locale.US).contains(".mpd")) {
                                                try {
                                                    JSONObject out = new JSONObject();
                                                    out.put("url", u);
                                                    out.put("kind", u.toLowerCase(Locale.US).contains(".m3u8") ? "hls" : "mp4");
                                                    JSONObject hdrs = new JSONObject();
                                                    String capRef = referer != null && !referer.isEmpty() ? referer : embedUrl;
                                                    hdrs.put("referer", capRef);
                                                    if (uaHolder[0] != null) hdrs.put("userAgent", uaHolder[0]);
                                                    out.put("headers", hdrs);
                                                    out.put("ref", capRef);
                                                    finishCapture.onReceiveValue(out);
                                                    return;
                                                } catch (Exception ignored) {}
                                            }
                                            if (!finished.get() && wvRef.get() == wv) overlayHandler.postDelayed(poll[0], 900L);
                                        }
                                    });
                            } catch (Exception ignored) {}
                        }
                    };
                    overlayHandler.postDelayed(poll[0], 900L);
                    overlayHandler.postDelayed(new Runnable() {
                        @Override public void run() {
                            if (finished.compareAndSet(false, true)) {
                                JSONObject best = pendingBest.get();
                                resultRef.set(best);
                                latch.countDown();
                                cleanupUi.run();
                            }
                        }
                    }, capMs);

                    if (referer != null && !referer.isEmpty()) {
                        wv.loadUrl(embedUrl, Collections.singletonMap("Referer", referer));
                    } else {
                        wv.loadUrl(embedUrl);
                    }
                } catch (Exception e) {
                    if (finished.compareAndSet(false, true)) latch.countDown();
                }
            }
        });

        try {
            latch.await(capMs + 1000L, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {}
        return resultRef.get();
    }

    /* A provider shell is only a means to a stream. When one answers with a
       dead page (500, "something went wrong", player config error) the next
       source in the ladder is loaded automatically. */
    private void openWebLadder(final String[] urls, final String title) {
        if (urls == null || urls.length == 0) return;
        final String[] ladder = urls.clone();
        runOnUiThread(new Runnable() {
            @Override public void run() {
                closeWebView();
                overlayUrls = ladder;
                overlayIndex = 0;
                overlayStepAt = 0L;
                overlayStalled = false;
                final FrameLayout box = new FrameLayout(MainActivity.this);
                box.setBackgroundColor(Color.BLACK);

                WebView wv = new WebView(MainActivity.this);
                wv.setBackgroundColor(Color.BLACK);
                WebSettings ws = wv.getSettings();
                ws.setJavaScriptEnabled(true);
                ws.setDomStorageEnabled(true);
                ws.setDatabaseEnabled(true);
                ws.setMediaPlaybackRequiresUserGesture(false);
                ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                ws.setJavaScriptCanOpenWindowsAutomatically(false);
                ws.setSupportMultipleWindows(false);
                ws.setLoadsImagesAutomatically(true);
                ws.setCacheMode(WebSettings.LOAD_DEFAULT);
                try {
                    String ua = ws.getUserAgentString();
                    if (ua != null) ws.setUserAgentString(ua.replace("; wv", "").replace("Version/4.0 ", ""));
                } catch (Exception ignored) {}
                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                wv.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public void onShowCustomView(View view, CustomViewCallback callback) {
                        if (customView != null) { callback.onCustomViewHidden(); return; }
                        customView = view;
                        customViewCallback = callback;
                        box.setVisibility(View.GONE);
                        root.addView(customView, new FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                        applyImmersive(true);
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                    }
                    @Override
                    public void onHideCustomView() {
                        if (customView == null) return;
                        root.removeView(customView);
                        customView = null;
                        box.setVisibility(View.VISIBLE);
                        if (customViewCallback != null) {
                            customViewCallback.onCustomViewHidden();
                            customViewCallback = null;
                        }
                        applyImmersive(false);
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
                    }
                });
                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        Uri u = request.getUrl();
                        if (u == null) return false;
                        String s = u.toString();
                        if (s.startsWith("http://") || s.startsWith("https://") || s.startsWith("about:")) return false;
                        return true;
                    }
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        if (view == overlayWeb) startOverlayWatch();
                    }
                    @Override
                    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                        if (request != null && request.isForMainFrame() && overlayUrls.length > 1) nextOverlayStep();
                    }
                    @Override
                    public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                        if (request != null && request.isForMainFrame() && response != null
                                && response.getStatusCode() >= 400 && overlayUrls.length > 1) {
                            nextOverlayStep();
                        }
                    }
                });
                box.addView(wv, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

                TextView close = new TextView(MainActivity.this);
                close.setText("✕");
                close.setTextColor(Color.WHITE);
                close.setTextSize(20f);
                close.setGravity(android.view.Gravity.CENTER);
                close.setBackgroundColor(Color.parseColor("#CC111111"));
                FrameLayout.LayoutParams cp = new FrameLayout.LayoutParams(dp(46), dp(46));
                cp.gravity = android.view.Gravity.TOP | android.view.Gravity.END;
                cp.topMargin = 0;
                cp.rightMargin = dp(10);
                close.setLayoutParams(cp);
                close.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) { closeWebView(); }
                });
                box.addView(close);

                root.addView(box, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                webOverlay = box;
                overlayWeb = wv;
                try { wv.loadUrl(overlayUrls[0]); } catch (Exception e) { closeWebView(); }
            }
        });
    }

    /* Dead provider shells do not always fail at the HTTP level: many answer
       200 with "Oops" or a player configuration error. A page can also mount
       a <video> that never receives a byte (CORS/DRM-dead stream). Probe after
       the page settles; a stalled player gets one retry before the ladder
       advances, so a slow-but-working provider is not skipped. */
    private static final String OVERLAY_PROBE =
            "(function(){try{"
            + "var b=document.body; if(!b) return 'empty';"
            + "var t=(b.innerText||'').toLowerCase();"
            + "var vs=document.querySelectorAll('video');"
            + "var f=document.querySelectorAll('iframe,embed,object').length;"
            + "var progress=false,attempting=false;"
            + "for(var i=0;i<vs.length;i++){var v=vs[i];"
            + "if(v.readyState>=2||v.currentTime>0) progress=true;"
            + "if(!v.paused||v.networkState===2) attempting=true;}"
            + "var dead=/oops|something went wrong|player configuration error|video not found|"
            + "file not found|no servers available|no source available|not available|"
            + "error (?:1[0-9][0-9]|4[0-9][0-9]|5[0-9][0-9])/.test(t);"
            + "if(dead&&!progress) return 'dead';"
            + "var txt=t.replace(/[^a-z0-9]+/g,'');"
            + "if(vs.length===0&&f===0&&txt.length<40) return 'empty';"
            + "if(vs.length>0&&!progress&&attempting) return 'stalled';"
            + "return 'ok';"
            + "}catch(e){return 'ok'}})()";

    private void startOverlayWatch() {
        cancelOverlayWatch();
        if (overlayWeb == null || overlayUrls.length < 2) return;
        overlayStalled = false;
        overlayWatch = new Runnable() {
            @Override public void run() {
                final WebView wv = overlayWeb;
                if (wv == null) return;
                try {
                    wv.evaluateJavascript(OVERLAY_PROBE, new ValueCallback<String>() {
                        @Override public void onReceiveValue(String value) {
                            if (overlayWeb == null || wv != overlayWeb) return;
                            if (value == null) return;
                            if (value.indexOf("stalled") >= 0) {
                                if (!overlayStalled) {
                                    overlayStalled = true;
                                    overlayHandler.postDelayed(overlayWatch, 12000L);
                                } else {
                                    nextOverlayStep();
                                }
                                return;
                            }
                            if (value.indexOf("dead") >= 0 || value.indexOf("empty") >= 0) {
                                nextOverlayStep();
                            }
                        }
                    });
                } catch (Exception ignored) {}
            }
        };
        overlayHandler.postDelayed(overlayWatch, 9000L);
    }

    private void cancelOverlayWatch() {
        if (overlayWatch != null) {
            overlayHandler.removeCallbacks(overlayWatch);
            overlayWatch = null;
        }
    }

    private void nextOverlayStep() {
        cancelOverlayWatch();
        if (overlayWeb == null) return;
        /* A single dead provider can report twice (HTTP status + page probe). */
        long now = android.os.SystemClock.elapsedRealtime();
        if (now - overlayStepAt < 1500L) return;
        overlayStepAt = now;
        if (overlayIndex + 1 >= overlayUrls.length) {
            Toast.makeText(this, "No source answered for this title", Toast.LENGTH_SHORT).show();
            return;
        }
        overlayIndex++;
        overlayStalled = false;
        try { overlayWeb.loadUrl(overlayUrls[overlayIndex]); } catch (Exception ignored) {}
    }

    private int dp(int v) {
        return Math.round(getResources().getDisplayMetrics().density * v);
    }

    private void closeWebView() {
        cancelOverlayWatch();
        overlayWeb = null;
        overlayUrls = new String[0];
        overlayIndex = 0;
        overlayStalled = false;
        if (webOverlay == null) return;
        FrameLayout box = webOverlay;
        webOverlay = null;
        try {
            for (int i = 0; i < box.getChildCount(); i++) {
                View c = box.getChildAt(i);
                if (c instanceof WebView) {
                    WebView w = (WebView) c;
                    w.loadUrl("about:blank");
                    w.destroy();
                }
            }
        } catch (Exception ignored) {}
        try { root.removeView(box); } catch (Exception ignored) {}
        if (customView != null) {
            try { root.removeView(customView); } catch (Exception ignored) {}
            customView = null;
            customViewCallback = null;
            applyImmersive(false);
        }
    }

    private void applyImmersive(boolean on) {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                if (on) {
                    c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                } else {
                    c.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                }
            }
        } else {
            if (on) {
                getWindow().getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            } else {
                getWindow().getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            }
        }
    }

    private JSONObject openBookVerifyWebView(final String sourceId, final String verifyUrl) {
        final JSONObject fallback = new JSONObject();
        try {
            fallback.put("ok", false);
            fallback.put("error", "Verification failed");
        } catch (Exception ignored) {}
        if (verifyUrl == null || verifyUrl.isEmpty()) return fallback;

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicBoolean finished = new AtomicBoolean(false);
        final AtomicReference<JSONObject> resultRef = new AtomicReference<>(fallback);
        final AtomicReference<Runnable> cleanupRef = new AtomicReference<>();

        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (isFinishing() || isDestroyed()) {
                    latch.countDown();
                    return;
                }
                booksVerifyActive = true;
                clearWebViewProxy();

                final FrameLayout box = new FrameLayout(MainActivity.this);
                box.setBackgroundColor(Color.parseColor("#E6090B12"));
                box.setClickable(true);
                box.setFocusable(true);

                final WebView wv = new WebView(MainActivity.this);
                final WebSettings ws = wv.getSettings();
                ws.setJavaScriptEnabled(true);
                ws.setDomStorageEnabled(true);
                ws.setDatabaseEnabled(true);
                ws.setUseWideViewPort(true);
                ws.setLoadWithOverviewMode(true);
                ws.setAllowFileAccess(false);
                ws.setAllowContentAccess(false);
                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);

                final Runnable[] pollTask = new Runnable[1];
                final Runnable cleanupUi = new Runnable() {
                    @Override public void run() {
                        if (pollTask[0] != null) overlayHandler.removeCallbacks(pollTask[0]);
                        booksVerifyActive = false;
                        if (vpn != null && !vpn.isBypassed() && (vpn.isOn() || vpn.isTunnelPortOpen() || vpn.isRelayOn())) {
                            installWebViewProxy();
                        }
                        try {
                            wv.stopLoading();
                            wv.loadUrl("about:blank");
                            wv.destroy();
                        } catch (Throwable ignored) {}
                        try {
                            if (box.getParent() == root) root.removeView(box);
                        } catch (Throwable ignored) {}
                    }
                };
                cleanupRef.set(cleanupUi);

                final android.webkit.ValueCallback<JSONObject> finishVerify = new android.webkit.ValueCallback<JSONObject>() {
                    @Override public void onReceiveValue(JSONObject payload) {
                        if (!finished.compareAndSet(false, true)) return;
                        resultRef.set(payload != null ? payload : fallback);
                        latch.countDown();
                        runOnUiThread(cleanupUi);
                    }
                };

                final Runnable attemptExtract = new Runnable() {
                    @Override public void run() {
                        if (finished.get()) return;
                        try {
                            final String js = "(function(){try{"
                                    + "var t=(document.title||'').toLowerCase();"
                                    + "var b=document.body?(document.body.innerText||'').toLowerCase():'';"
                                    + "var h=document.documentElement?document.documentElement.outerHTML:'';"
                                    + "var cf=t.indexOf('just a moment')!==-1||t.indexOf('attention required')!==-1"
                                    + "||b.indexOf('verify you are human')!==-1||b.indexOf('checking your browser')!==-1"
                                    + "||b.indexOf('performing security verification')!==-1"
                                    + "||h.indexOf('challenge-platform')!==-1||h.indexOf('cf-turnstile')!==-1;"
                                    + "return JSON.stringify({cf:cf,url:location.href,len:h.length,html:cf?'':h});"
                                    + "}catch(e){return JSON.stringify({cf:true,err:String(e)});}})()";
                            wv.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                                @Override public void onReceiveValue(String raw) {
                                    if (finished.get() || raw == null || "null".equals(raw)) return;
                                    try {
                                        String inner = new org.json.JSONTokener(raw).nextValue().toString();
                                        JSONObject obj = new JSONObject(inner);
                                        if (!obj.optBoolean("cf", true) && obj.optInt("len", 0) > 600) {
                                            String finalUrl = obj.optString("url", verifyUrl);
                                            String cookie = "";
                                            try {
                                                String c1 = CookieManager.getInstance().getCookie(finalUrl);
                                                String c2 = CookieManager.getInstance().getCookie(verifyUrl);
                                                cookie = c1 != null && !c1.isEmpty() ? c1 : (c2 != null ? c2 : "");
                                            } catch (Throwable ignored) {}
                                            JSONObject ok = new JSONObject();
                                            ok.put("ok", true);
                                            ok.put("verified", true);
                                            ok.put("source", sourceId);
                                            ok.put("finalUrl", finalUrl);
                                            ok.put("cookie", cookie);
                                            ok.put("html", obj.optString("html", ""));
                                            finishVerify.onReceiveValue(ok);
                                        }
                                    } catch (Throwable ignored) {}
                                }
                            });
                        } catch (Throwable ignored) {}
                    }
                };

                pollTask[0] = new Runnable() {
                    @Override public void run() {
                        if (finished.get()) return;
                        attemptExtract.run();
                        if (!finished.get()) overlayHandler.postDelayed(this, 650L);
                    }
                };

                wv.setWebViewClient(new WebViewClient() {
                    @Override public void onPageFinished(WebView view, String url) {
                        if (!finished.get()) {
                            overlayHandler.postDelayed(attemptExtract, 350L);
                        }
                    }
                });

                FrameLayout.LayoutParams wp = new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
                wp.topMargin = dp(52);
                box.addView(wv, wp);

                TextView bar = new TextView(MainActivity.this);
                bar.setText("Source Verification (" + sourceId + ") — Direct Check");
                bar.setTextColor(Color.WHITE);
                bar.setTextSize(14f);
                bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
                bar.setPadding(dp(16), 0, dp(64), 0);
                bar.setBackgroundColor(Color.parseColor("#FF10131C"));
                FrameLayout.LayoutParams bp = new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
                bp.gravity = android.view.Gravity.TOP;
                box.addView(bar, bp);

                TextView close = new TextView(MainActivity.this);
                close.setText("✕");
                close.setTextColor(Color.WHITE);
                close.setTextSize(18f);
                close.setGravity(android.view.Gravity.CENTER);
                close.setBackgroundColor(Color.parseColor("#FF202534"));
                FrameLayout.LayoutParams cp = new FrameLayout.LayoutParams(dp(44), dp(44));
                cp.gravity = android.view.Gravity.TOP | android.view.Gravity.END;
                cp.topMargin = dp(4);
                cp.rightMargin = dp(8);
                close.setLayoutParams(cp);
                close.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) {
                        JSONObject cancelled = new JSONObject();
                        try {
                            cancelled.put("ok", false);
                            cancelled.put("error", "Verification closed");
                        } catch (Exception ignored) {}
                        finishVerify.onReceiveValue(cancelled);
                    }
                });
                box.addView(close);

                root.addView(box, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                overlayHandler.postDelayed(pollTask[0], 800L);
                try { wv.loadUrl(verifyUrl); } catch (Throwable t) { finishVerify.onReceiveValue(fallback); }
            }
        });

        try {
            if (!latch.await(45, TimeUnit.SECONDS)) {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (!finished.compareAndSet(false, true)) return;
                        Runnable r = cleanupRef.get();
                        if (r != null) r.run();
                        else {
                            booksVerifyActive = false;
                            if (vpn != null && !vpn.isBypassed() && (vpn.isOn() || vpn.isTunnelPortOpen() || vpn.isRelayOn())) {
                                installWebViewProxy();
                            }
                        }
                    }
                });
                JSONObject timedOut = new JSONObject();
                try {
                    timedOut.put("ok", false);
                    timedOut.put("error", "Verification timed out");
                } catch (Exception ignored) {}
                return timedOut;
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }
        return resultRef.get();
    }

    /* ---------------- in-app update download + install ---------------- */

    private File updatesDir() throws java.io.IOException {
        File dir = new File(getCacheDir(), "updates");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new java.io.IOException("no update directory");
        return dir;
    }

    private static String safeFileName(String version) {
        String v = version == null ? "" : version.replaceAll("[^0-9A-Za-z._-]", "");
        if (v.isEmpty()) v = "latest";
        return "SuperBox-" + v + ".apk";
    }

    private void emitUpdateProgress(long received, long total, boolean done, String error) {
        String payload;
        try {
            JSONObject o = new JSONObject();
            o.put("received", received);
            o.put("total", total);
            o.put("done", done);
            if (error != null) o.put("error", error);
            payload = o.toString();
        } catch (Exception e) {
            return;
        }
        final String js = "window.__SB_UPDATE_PROGRESS&&window.__SB_UPDATE_PROGRESS(" + payload + ");";
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (web != null) web.evaluateJavascript(js, null);
                } catch (Throwable ignored) {
                }
            }
        });
    }

    /* GitHub-hosted only: the bridge is reachable from any page the WebView
       loads, so an arbitrary URL must never turn into an APK install. */
    private static String checkedUpdateUrl(String raw) throws Exception {
        URL u = new URL(raw == null ? "" : raw);
        if (!"https".equalsIgnoreCase(u.getProtocol())) throw new Exception("update must use https");
        String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.US);
        if (!(host.equals("github.com") || host.endsWith(".github.com")
                || host.endsWith(".githubusercontent.com"))) {
            throw new Exception("untrusted update host");
        }
        return u.toString();
    }

    private void downloadUpdate(final String rawUrl, final String version) {
        if (updateDownloading) {
            Toast.makeText(this, "Update already downloading", Toast.LENGTH_SHORT).show();
            return;
        }
        final String url;
        try {
            url = checkedUpdateUrl(rawUrl);
        } catch (Exception e) {
            Toast.makeText(this, "Update link rejected", Toast.LENGTH_SHORT).show();
            return;
        }
        updateDownloading = true;
        CrashLog.note(this, "update download started: " + version);
        new Thread(new Runnable() {
            @Override public void run() {
                File out = null;
                HttpURLConnection conn = null;
                try {
                    File dir = updatesDir();
                    File[] old = dir.listFiles();
                    if (old != null) {
                        for (File f : old) {
                            if (f.isFile() && f.getName().toLowerCase(Locale.US).endsWith(".apk")) f.delete();
                        }
                    }
                    out = new File(dir, safeFileName(version));
                    File part = new File(dir, out.getName() + ".part");
                    if (part.exists()) part.delete();

                    conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setInstanceFollowRedirects(true);
                    conn.setConnectTimeout(20000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", "SuperBox-Updater");
                    conn.setRequestProperty("Accept", "application/octet-stream");
                    int code = conn.getResponseCode();
                    if (code != 200) throw new java.io.IOException("HTTP " + code);
                    long total = conn.getContentLengthLong();
                    InputStream in = new BufferedInputStream(conn.getInputStream(), 64 * 1024);
                    FileOutputStream fos = new FileOutputStream(part);
                    long got = 0L;
                    long lastTick = 0L;
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        fos.write(buf, 0, n);
                        got += n;
                        long now = System.currentTimeMillis();
                        if (now - lastTick > 400L) {
                            lastTick = now;
                            emitUpdateProgress(got, total, false, null);
                        }
                    }
                    fos.flush();
                    try { fos.getFD().sync(); } catch (Exception ignored) { }
                    fos.close();
                    in.close();
                    if (part.length() < 1024 * 1024) throw new java.io.IOException("download too small");
                    if (out.exists()) out.delete();
                    if (!part.renameTo(out)) throw new java.io.IOException("could not finalise download");
                    CrashLog.note(MainActivity.this, "update downloaded: " + out.getName()
                            + " (" + out.length() + " bytes)");
                    emitUpdateProgress(out.length(), out.length(), true, null);
                    updateDownloading = false;
                    installApk(out);
                } catch (final Exception e) {
                    updateDownloading = false;
                    CrashLog.note(MainActivity.this, "update download failed: " + e);
                    if (out != null) {
                        try { new File(out.getParentFile(), out.getName() + ".part").delete(); } catch (Exception ignored) { }
                    }
                    emitUpdateProgress(0, 0, true, e.getMessage() == null ? "download failed" : e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
        }, "superbox-update-download").start();
    }

    private void installDownloadedUpdate(String path) {
        try {
            File dir = updatesDir();
            File file;
            if (path == null || path.trim().isEmpty()) {
                File newest = null;
                File[] list = dir.listFiles();
                if (list != null) {
                    for (File f : list) {
                        if (f.isFile() && f.getName().toLowerCase(Locale.US).endsWith(".apk")
                                && (newest == null || f.lastModified() > newest.lastModified())) {
                            newest = f;
                        }
                    }
                }
                file = newest;
            } else {
                file = new File(path);
            }
            if (file == null || !file.isFile()) throw new Exception("no downloaded update");
            installApk(file);
        } catch (Exception e) {
            Toast.makeText(this, "No update ready to install", Toast.LENGTH_SHORT).show();
        }
    }

    private void installApk(final File file) {
        try {
            File dir = updatesDir();
            String root = dir.getCanonicalPath();
            String target = file.getCanonicalPath();
            if (!target.startsWith(root + File.separator)) throw new Exception("outside updates");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !getPackageManager().canRequestPackageInstalls()) {
                pendingInstall = file;
                emitUpdateProgress(0, 0, true, "permission");
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        Toast.makeText(MainActivity.this,
                                "Allow SuperBox to install unknown apps, then tap Install again",
                                Toast.LENGTH_LONG).show();
                        try {
                            Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + getPackageName()));
                            startActivity(i);
                        } catch (Exception ignored) {
                        }
                    }
                });
                return;
            }
            Uri uri = UpdateFileProvider.uriFor(this, file);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(i);
            pendingInstall = null;
            CrashLog.note(this, "package installer opened for " + file.getName());
        } catch (final Exception e) {
            CrashLog.note(this, "install failed: " + e);
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Toast.makeText(MainActivity.this, "Could not open the installer", Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    private void keepScreenOn(boolean on) {
        if (on) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    /* Android TV remotes deliver D-pad and media buttons to the Activity.
       Forward them into the WebView's tv-mode engine; the phone build keeps
       native WebView key handling. */
    private boolean isTelevisionUi() {
        try {
            if (getPackageName().endsWith(".tv")) return true;
            return (getResources().getConfiguration().uiMode
                    & android.content.res.Configuration.UI_MODE_TYPE_MASK)
                    == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION;
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public boolean dispatchKeyEvent(android.view.KeyEvent event) {
        if (web == null) return super.dispatchKeyEvent(event);
        if (event.isFromSource(android.view.InputDevice.SOURCE_MOUSE)) {
            return super.dispatchKeyEvent(event);
        }
        int key = event.getKeyCode();
        String mediaName = null;
        switch (key) {
            case android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case android.view.KeyEvent.KEYCODE_MEDIA_PLAY:
            case android.view.KeyEvent.KEYCODE_MEDIA_PAUSE: mediaName = "playpause"; break;
            case android.view.KeyEvent.KEYCODE_MEDIA_NEXT: mediaName = "next"; break;
            case android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS: mediaName = "prev"; break;
            case android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: mediaName = "forward"; break;
            case android.view.KeyEvent.KEYCODE_MEDIA_REWIND: mediaName = "rewind"; break;
        }
        if (mediaName != null) {
            if (event.getAction() == android.view.KeyEvent.ACTION_DOWN) {
                try {
                    String script = isTelevisionUi()
                            ? ("window.SBTVKey&&window.SBTVKey('" + mediaName + "')")
                            : ("window.SBMediaKey&&window.SBMediaKey('" + mediaName + "')");
                    web.evaluateJavascript(script, null);
                } catch (Throwable ignored) {}
            }
            return true;
        }
        if (!isTelevisionUi()) return super.dispatchKeyEvent(event);
        String name = null;
        switch (key) {
            case android.view.KeyEvent.KEYCODE_DPAD_UP: name = "up"; break;
            case android.view.KeyEvent.KEYCODE_DPAD_DOWN: name = "down"; break;
            case android.view.KeyEvent.KEYCODE_DPAD_LEFT: name = "left"; break;
            case android.view.KeyEvent.KEYCODE_DPAD_RIGHT: name = "right"; break;
            case android.view.KeyEvent.KEYCODE_DPAD_CENTER:
            case android.view.KeyEvent.KEYCODE_ENTER:
            case android.view.KeyEvent.KEYCODE_NUMPAD_ENTER: name = "enter"; break;
            case android.view.KeyEvent.KEYCODE_CHANNEL_UP: name = "channelup"; break;
            case android.view.KeyEvent.KEYCODE_CHANNEL_DOWN: name = "channeldown"; break;
            case android.view.KeyEvent.KEYCODE_MENU: name = "menu"; break;
            default: return super.dispatchKeyEvent(event);
        }
        if (event.getAction() == android.view.KeyEvent.ACTION_DOWN) {
            try {
                web.evaluateJavascript(
                        "window.SBTVKey&&window.SBTVKey('" + name + "')", null);
            } catch (Throwable ignored) {}
        }
        return true;
    }

    @Override
    public void onBackPressed() {
        if (webOverlay != null) {
            closeWebView();
            return;
        }
        if (customView != null) {
            web.getWebChromeClient().onHideCustomView();
            return;
        }
        web.evaluateJavascript(
                "(function(){try{return window.sbBack?window.sbBack():false}catch(e){return false}})()",
                new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        if (value == null || "false".equals(value) || "null".equals(value)
                                || "undefined".equals(value)) {
                            finish();
                        }
                    }
                });
    }

    @Override
    protected void onPause() {
        if (web != null && !backgroundAudio) {
            web.evaluateJavascript("window.sbPause&&window.sbPause()", null);
            web.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        File retry = pendingInstall;
        if (retry != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && getPackageManager().canRequestPackageInstalls()) {
            pendingInstall = null;
            installApk(retry);
        }
    }

    @Override
    protected void onDestroy() {
        overlayHandler.removeCallbacks(proxySync);
        if (server != null) server.stop();
        if (vpn != null) vpn.stop();
        stopHtvProbe();
        closeWebView();
        if (web != null) {
            web.loadUrl("about:blank");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    public class Bridge {
        @JavascriptInterface
        public void setImmersive(final boolean on) {
            runOnUiThread(new Runnable() {
                @Override public void run() { MainActivity.this.applyImmersive(on); }
            });
        }

        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            runOnUiThread(new Runnable() {
                @Override public void run() { MainActivity.this.keepScreenOn(on); }
            });
        }

        @JavascriptInterface
        public void setLandscape(final boolean on) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    setRequestedOrientation(on
                            ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                            : ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
                }
            });
        }

        @JavascriptInterface
        public void toggleOrientation() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    int o = getResources().getConfiguration().orientation;
                    setRequestedOrientation(o == android.content.res.Configuration.ORIENTATION_LANDSCAPE
                            ? ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                            : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                }
            });
        }

        @JavascriptInterface
        public void toast(final String msg) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public String version() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "2.0.0";
            }
        }

        /* In-app updater: download the release APK into cache/updates, then
           hand it to the system installer through UpdateFileProvider. */
        @JavascriptInterface
        public void installUpdate(final String url, final String version) {
            runOnUiThread(new Runnable() {
                @Override public void run() { downloadUpdate(url, version); }
            });
        }

        @JavascriptInterface
        public void installDownloadedUpdate(final String path) {
            runOnUiThread(new Runnable() {
                @Override public void run() { installDownloadedUpdate(path); }
            });
        }

        @JavascriptInterface
        public String crashLog() {
            return CrashLog.read(MainActivity.this);
        }

        @JavascriptInterface
        public String crashLogPath() {
            return CrashLog.path(MainActivity.this);
        }

        @JavascriptInterface
        public void openWeb(final String url, final String title) {
            if (url == null || url.isEmpty()) return;
            MainActivity.this.openWebView(url, title);
        }

        /* Same overlay, but with an ordered list of provider shells. Each dead
           one is skipped automatically until a playable source answers. */
        @JavascriptInterface
        public void openLadder(final String jsonUrls, final String title) {
            if (jsonUrls == null || jsonUrls.isEmpty()) return;
            ArrayList<String> list = new ArrayList<String>();
            try {
                JSONArray arr = new JSONArray(jsonUrls);
                for (int i = 0; i < arr.length(); i++) {
                    String u = arr.optString(i, "");
                    if (u != null && !u.isEmpty()) list.add(u);
                }
            } catch (Exception e) {
                return;
            }
            if (list.isEmpty()) return;
            MainActivity.this.openWebLadder(list.toArray(new String[list.size()]), title);
        }

        /* Start the offscreen nhplayer challenge for a Hentai.tv title. The
           signed URL comes back through window.__SB_HTV_SIGNED. */
        @JavascriptInterface
        public void htvProbe(final String playerUrl) {
            startHtvProbe(playerUrl);
        }

        @JavascriptInterface
        public void htvCancel() {
            runOnUiThread(new Runnable() {
                @Override public void run() { stopHtvProbe(); }
            });
        }

        /* Save the player canvas as a PNG inside the app's Pictures folder. */
        @JavascriptInterface
        public void saveScreenshot(final String dataUrl, final String name) {
            try {
                String b64 = dataUrl == null ? "" : dataUrl.substring(dataUrl.indexOf(',') + 1);
                byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_PICTURES), "SuperBox");
                if (!dir.exists()) dir.mkdirs();
                String safe = (name == null || name.isEmpty()) ? "SuperBox.png"
                        : name.replaceAll("[^A-Za-z0-9._-]", "_");
                final File out = new File(dir, safe);
                FileOutputStream fo = new FileOutputStream(out);
                try { fo.write(raw); } finally { fo.close(); }
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        Toast.makeText(MainActivity.this, "Screenshot saved: " + out.getAbsolutePath(),
                                Toast.LENGTH_LONG).show();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        Toast.makeText(MainActivity.this, "Screenshot failed", Toast.LENGTH_SHORT).show();
                    }
                });
            }
        }

        @JavascriptInterface
        public void pip() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (Build.VERSION.SDK_INT < 26) {
                        Toast.makeText(MainActivity.this, "Picture-in-Picture needs Android 8+", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    try {
                        enterPictureInPictureMode(new PictureInPictureParams.Builder()
                                .setAspectRatio(new Rational(16, 9)).build());
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Picture-in-Picture is unavailable", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public void keepAudio(final boolean on) {
            backgroundAudio = on;
        }

        @JavascriptInterface
        public void setScreenBrightness(final float level) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        WindowManager.LayoutParams lp = getWindow().getAttributes();
                        lp.screenBrightness = (level < 0f)
                                ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                                : Math.max(0.02f, Math.min(1.0f, level));
                        getWindow().setAttributes(lp);
                    } catch (Throwable ignored) {}
                }
            });
        }

        @JavascriptInterface
        public int getBatteryPct() {
            try {
                Intent st = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
                if (st == null) return -1;
                int lvl = st.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = st.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
                if (lvl < 0 || scale <= 0) return -1;
                return Math.round((lvl * 100f) / scale);
            } catch (Throwable ignored) {
                return -1;
            }
        }

        @JavascriptInterface
        public boolean isTv() {
            return isTelevisionUi();
        }

        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(new Runnable() {
                @Override public void run() { finish(); }
            });
        }
    }
}
