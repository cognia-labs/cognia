package com.cognia.mobile;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;
import androidx.core.content.IntentCompat;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Reads the files of an {@code ACTION_SEND} / {@code ACTION_SEND_MULTIPLE} share into
 * {@link CogniaShareIntakeStore} (F6). {@link MainActivity} starts the copy before the bridge
 * sees the launch, on a background thread while the activity still holds the sender's
 * temporary read grant; {@link CogniaShareIntakePlugin} waits for it when the share screen
 * asks for the files.
 *
 * Only {@code content://} streams from another app are read. A {@code file://} URI, or a
 * content URI served by this app's own providers, would have this app read its own private
 * files on another app's say-so and put them in a draft; such items are listed as unreadable.
 */
final class CogniaShareIntake {
    private static final String TAG = "CogniaShareIntake";
    private static final ExecutorService COPIER = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "cognia-share-intake");
        thread.setDaemon(true);
        return thread;
    });
    /** Copies running in this process, by share id. */
    private static final Map<String, CountDownLatch> COPYING = new ConcurrentHashMap<>();

    private CogniaShareIntake() {}

    static CogniaShareIntakeStore store(Context context) {
        return new CogniaShareIntakeStore(context.getCacheDir());
    }

    /** The streams a share intent carries, in order and without duplicates. */
    static List<Uri> streams(Intent intent) {
        Set<Uri> uris = new LinkedHashSet<>();
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri stream = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (stream != null) uris.add(stream);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> streams = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (streams != null) {
                for (Uri stream : streams) if (stream != null) uris.add(stream);
            }
        }
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
        }
        return new ArrayList<>(uris);
    }

    /** A content URI another app serves; never a file path, never one of this app's providers. */
    static boolean isReadable(String scheme, String authority, String packageName) {
        if (!ContentResolver.SCHEME_CONTENT.equals(scheme) || authority == null) return false;
        String host = authority.contains("@") ? authority.substring(authority.lastIndexOf('@') + 1) : authority;
        return !host.equals(packageName) && !host.startsWith(packageName + ".");
    }

    /** Start copying {@code uris} for {@code shareId}; returns at once. */
    static void start(Context context, String shareId, List<Uri> uris, String intentType) {
        start(context, shareId, uris, intentType, null, null, null);
    }

    /** Start copying {@code uris} and optional accompanying text/title/url metadata (P02). */
    static void start(
        Context context,
        String shareId,
        List<Uri> uris,
        String intentType,
        String title,
        String text,
        String url
    ) {
        Context app = context.getApplicationContext();
        CogniaShareIntakeStore.ShareMetadata metadata =
            new CogniaShareIntakeStore.ShareMetadata(title, text, url);
        CountDownLatch done = new CountDownLatch(1);
        COPYING.put(shareId, done);
        COPIER.execute(() -> {
            try {
                List<CogniaShareIntakeStore.Source> sources = new ArrayList<>();
                for (Uri uri : uris) sources.add(new UriSource(app, uri, intentType));
                store(app).intake(shareId, sources, System.currentTimeMillis(), metadata);
            } catch (IOException | RuntimeException error) {
                // No manifest: the share screen reads this share as interrupted.
                Log.w(TAG, "share intake failed", error);
            } finally {
                COPYING.remove(shareId);
                done.countDown();
            }
        });
    }

    /** Wait up to {@code timeoutMs} for a copy running in this process; true when none is. */
    static boolean awaitCopy(String shareId, long timeoutMs) {
        CountDownLatch done = COPYING.get(shareId);
        if (done == null) return true;
        try {
            return done.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    static Set<String> copying() {
        return COPYING.keySet();
    }

    /** One shared URI, described and opened through the content resolver on the copier thread. */
    private static final class UriSource implements CogniaShareIntakeStore.Source {
        private final Context context;
        private final Uri uri;
        private final boolean readable;
        private String name;
        private long size = -1;
        private final String mimeType;

        UriSource(Context context, Uri uri, String intentType) {
            this.context = context;
            this.uri = uri;
            this.readable = isReadable(uri.getScheme(), uri.getAuthority(), context.getPackageName());
            String type = null;
            if (readable) {
                try {
                    type = context.getContentResolver().getType(uri);
                } catch (RuntimeException ignored) {
                    // A provider that cannot say is described by the intent's type below.
                }
                describe();
            } else {
                name = uri.getLastPathSegment();
            }
            this.mimeType = type != null ? type : intentType;
        }

        private void describe() {
            String[] columns = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
            try (Cursor cursor = context.getContentResolver().query(uri, columns, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (nameColumn >= 0 && !cursor.isNull(nameColumn)) name = cursor.getString(nameColumn);
                    if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) size = cursor.getLong(sizeColumn);
                }
            } catch (RuntimeException ignored) {
                // Name and size stay unknown: the copy still counts the bytes against the limit.
            }
            if (name == null) name = uri.getLastPathSegment();
        }

        @Override
        public String displayName() {
            return name;
        }

        @Override
        public String mimeType() {
            return mimeType;
        }

        @Override
        public long declaredSize() {
            return size;
        }

        @Override
        public InputStream open() throws IOException {
            if (!readable) throw new IOException("not a stream another app shares");
            InputStream in = context.getContentResolver().openInputStream(uri);
            if (in == null) throw new IOException("the provider returned no stream");
            return in;
        }
    }
}
