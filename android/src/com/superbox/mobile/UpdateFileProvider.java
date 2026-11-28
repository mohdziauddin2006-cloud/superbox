package com.superbox.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Zero-dependency replacement for androidx.core.content.FileProvider.
 *
 * The old manifest declared androidx.core.content.FileProvider, but the build
 * never packaged AndroidX Core. Android therefore threw ClassNotFoundException
 * while instantiating the application, before MainActivity.onCreate() could
 * run. This provider only exposes files inside cacheDir/updates and keeps the
 * same content:// authority so the in-app updater can hand an APK to the
 * package installer.
 */
public class UpdateFileProvider extends ContentProvider {

    private static final String UPDATES = "updates";
    private static final String[] PROJECTION = {
            OpenableColumns.DISPLAY_NAME,
            OpenableColumns.SIZE
    };

    @Override
    public boolean onCreate() {
        CrashLog.note(getContext(), "UpdateFileProvider created");
        return true;
    }

    private static String authority(Context context) {
        return context.getPackageName() + ".fileprovider";
    }

    public static Uri uriFor(Context context, File file) {
        String name = file == null ? "update.apk" : file.getName();
        return Uri.parse("content://" + authority(context) + "/" + UPDATES + "/" + Uri.encode(name));
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        Context ctx = getContext();
        if (ctx == null) throw new FileNotFoundException("provider has no context");
        if (uri == null) throw new FileNotFoundException("missing uri");
        if (!authority(ctx).equals(uri.getAuthority())) {
            throw new FileNotFoundException("unknown authority");
        }
        String path = uri.getPath();
        if (path == null || !path.startsWith("/" + UPDATES + "/")) {
            throw new FileNotFoundException("path outside updates");
        }
        String name = path.substring(("/" + UPDATES + "/").length());
        if (name.isEmpty() || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0
                || name.contains("..") || name.indexOf('\u0000') >= 0) {
            throw new FileNotFoundException("invalid update name");
        }
        File dir = new File(ctx.getCacheDir(), UPDATES);
        File file = new File(dir, name);
        try {
            String root = dir.getCanonicalPath();
            String target = file.getCanonicalPath();
            if (!target.startsWith(root + File.separator)) {
                throw new FileNotFoundException("path escaped updates");
            }
        } catch (java.io.IOException e) {
            throw new FileNotFoundException("could not resolve update path");
        }
        return file;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = resolve(uri);
        if (!file.isFile()) throw new FileNotFoundException("update not found");
        int flags;
        if ("r".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_ONLY;
        } else if ("w".equals(mode) || "wt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_WRITE_ONLY
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else if ("wa".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_WRITE_ONLY
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_APPEND;
        } else if ("rw".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE
                    | ParcelFileDescriptor.MODE_CREATE;
        } else if ("rwt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else {
            throw new FileNotFoundException("unsupported mode " + mode);
        }
        return ParcelFileDescriptor.open(file, flags);
    }

    @Override
    public String getType(Uri uri) {
        String name = "";
        try {
            name = resolve(uri).getName().toLowerCase(java.util.Locale.US);
        } catch (FileNotFoundException ignored) {
        }
        if (name.endsWith(".apk")) return "application/vnd.android.package-archive";
        return "application/octet-stream";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        try {
            File file = resolve(uri);
            if (!file.isFile()) return null;
            String[] cols = projection == null ? PROJECTION : projection;
            MatrixCursor cursor = new MatrixCursor(cols, 1);
            Object[] row = new Object[cols.length];
            for (int i = 0; i < cols.length; i++) {
                if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = file.getName();
                else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = file.length();
                else row[i] = null;
            }
            cursor.addRow(row);
            return cursor;
        } catch (FileNotFoundException e) {
            return null;
        }
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
