package com.superbox.mobile;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Persistent crash + boot breadcrumb log.
 *
 * The 1.4.1 APK died before MainActivity.onCreate() because the manifest
 * declared a provider class that was never packaged. Nothing was written
 * anywhere, so the crash looked like an instant black screen. This logger is
 * installed from Application.onCreate(), which runs before Android
 * instantiates content providers, and keeps a readable file at:
 *
 *   Android/data/com.superbox.mobile/files/crash.log
 *
 * with an internal-storage mirror at files/crash.log. Every write is
 * best-effort and can never throw into the caller.
 */
public final class CrashLog {

    private static final String TAG = "SuperBoxCrash";
    private static final String FILE_NAME = "crash.log";
    private static final long MAX_BYTES = 512L * 1024L;
    private static final Object LOCK = new Object();
    private static volatile boolean installed = false;
    private static volatile File primary = null;
    private static volatile File mirror = null;

    private CrashLog() {
    }

    public static void install(Context context) {
        if (context == null) return;
        synchronized (LOCK) {
            if (installed) return;
            installed = true;
            Context app = context.getApplicationContext();
            primary = resolve(app, true);
            mirror = resolve(app, false);
            write(app, "===== SuperBox " + version(app) + " boot =====");
            write(app, "device=" + Build.MANUFACTURER + " " + Build.MODEL
                    + " android=" + Build.VERSION.RELEASE + " sdk=" + Build.VERSION.SDK_INT
                    + " abi=" + (Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "?"));
            final Thread.UncaughtExceptionHandler previous =
                    Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
                @Override
                public void uncaughtException(Thread thread, Throwable error) {
                    try {
                        StringWriter sw = new StringWriter();
                        PrintWriter pw = new PrintWriter(sw);
                        error.printStackTrace(pw);
                        pw.flush();
                        write(null, "FATAL on thread '" + thread.getName() + "'\n" + sw);
                    } catch (Throwable ignored) {
                    }
                    if (previous != null) {
                        previous.uncaughtException(thread, error);
                    }
                }
            });
        }
    }

    public static void note(Context context, String message) {
        if (message == null) return;
        write(context, message);
    }

    /** Full log text, newest last. Returns an empty string when absent. */
    public static String read(Context context) {
        Context app = context == null ? null : context.getApplicationContext();
        File file = primary;
        if (file == null || !file.isFile()) file = mirror;
        if (file == null) file = resolve(app, false);
        if (file == null || !file.isFile()) return "";
        StringBuilder sb = new StringBuilder();
        BufferedReader reader = null;
        try {
            reader = new BufferedReader(new InputStreamReader(new FileInputStream(file), "UTF-8"));
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
                if (sb.length() > 256 * 1024) break;
            }
        } catch (Throwable ignored) {
        } finally {
            if (reader != null) {
                try { reader.close(); } catch (Throwable ignored) { }
            }
        }
        return sb.toString();
    }

    public static String path(Context context) {
        File file = primary;
        if (file == null) file = resolve(context == null ? null : context.getApplicationContext(), true);
        return file == null ? "" : file.getAbsolutePath();
    }

    private static File resolve(Context context, boolean external) {
        if (context == null) return null;
        try {
            File dir = external ? context.getExternalFilesDir(null) : context.getFilesDir();
            if (dir == null) dir = context.getFilesDir();
            if (dir == null) return null;
            if (!dir.isDirectory() && !dir.mkdirs()) return null;
            return new File(dir, FILE_NAME);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String version(Context context) {
        if (context == null) return "?";
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName + " (" + info.versionCode + ")";
        } catch (Throwable ignored) {
            return "?";
        }
    }

    private static void write(Context context, String message) {
        String stamp = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(new Date());
        String line = "[" + stamp + "] " + message + "\n";
        try { Log.i(TAG, message); } catch (Throwable ignored) { }
        File[] targets = { primary, mirror };
        if (context != null && (primary == null || mirror == null)) {
            if (primary == null) primary = resolve(context.getApplicationContext(), true);
            if (mirror == null) mirror = resolve(context.getApplicationContext(), false);
            targets = new File[] { primary, mirror };
        }
        synchronized (LOCK) {
            for (File file : targets) {
                if (file == null) continue;
                append(file, line);
            }
        }
    }

    private static void append(File file, String line) {
        FileOutputStream out = null;
        try {
            if (file.length() > MAX_BYTES) {
                File old = new File(file.getParentFile(), FILE_NAME + ".old");
                if (old.exists()) old.delete();
                file.renameTo(old);
            }
            out = new FileOutputStream(file, true);
            out.write(line.getBytes("UTF-8"));
            out.flush();
            try { out.getFD().sync(); } catch (Throwable ignored) { }
        } catch (Throwable ignored) {
        } finally {
            if (out != null) {
                try { out.close(); } catch (Throwable ignored) { }
            }
        }
    }
}
