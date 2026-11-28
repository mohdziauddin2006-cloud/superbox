package com.superbox.mobile;

import android.app.Application;

/**
 * Application entry point. Installs the crash logger before any activity or
 * content provider is created, so a manifest/DEX mismatch can never fail
 * silently again.
 */
public class SuperBoxApp extends Application {

    @Override
    public void onCreate() {
        super.onCreate();
        CrashLog.install(this);
        CrashLog.note(this, "application created");
    }
}
