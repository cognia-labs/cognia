package com.cognia.mobile;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Files a share-sheet launch carried, copied into the app's own cache (F6; the web side is
 * lib/capacitor/share-intake.ts). Plain Java with no Android types, so the JVM tests cover it.
 *
 * Each share gets {@code share-intake/<shareId>/}: the copied files under fixed names
 * ({@code item-<n>}, so no name another app chose ever becomes a path) and a
 * {@code manifest.json} written last and atomically. A directory without a manifest is a copy
 * that never finished (the process died), which is how {@link #read} tells "interrupted" from
 * "ready".
 *
 * The limits are the composer's (lib/chat/attachments/prepare.ts COMPOSER_MAX_ATTACHMENTS and
 * COMPOSER_MAX_ATTACHMENT_BYTES): shared files land in a conversation draft, and a draft keeps
 * the bytes of an attachment only up to that size. Anything past them is listed with a reason
 * instead of copied, so the share screen can say what was left out.
 */
final class CogniaShareIntakeStore {
    static final int MAX_ITEMS = 6;
    static final long MAX_ITEM_BYTES = 10L * 1024 * 1024;
    /** Same horizon as the web ledger of finished shares (lib/capacitor/share-intent.ts). */
    static final long MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000;
    static final String DIR = "share-intake";
    static final String MANIFEST = "manifest.json";

    static final String SKIPPED_TOO_LARGE = "too_large";
    static final String SKIPPED_TOO_MANY = "too_many";
    static final String SKIPPED_UNREADABLE = "unreadable";

    private static final Pattern SHARE_ID = Pattern.compile("^[A-Za-z0-9-]{8,64}$");
    private static final Pattern MIME = Pattern.compile("^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$");
    private static final int MAX_NAME_LENGTH = 120;
    /** Bound persisted share metadata so cold-start recovery cannot bloat cache (P02). */
    static final int MAX_METADATA_CHARS = 65_536;

    /** Optional text/title/link accompanying shared files so icon cold-start recovers them (P02). */
    static final class ShareMetadata {
        final String title;
        final String text;
        final String url;

        ShareMetadata(String title, String text, String url) {
            this.title = clipMetadata(title);
            this.text = clipMetadata(text);
            this.url = clipMetadata(url);
        }

        private static String clipMetadata(String raw) {
            if (raw == null) return null;
            String trimmed = raw.trim();
            if (trimmed.isEmpty()) return null;
            return trimmed.length() > MAX_METADATA_CHARS
                ? trimmed.substring(0, MAX_METADATA_CHARS)
                : trimmed;
        }
    }

    /** One shared item as the sending app described it; opened only when it is copied. */
    interface Source {
        /** The sender's name for it, or null. */
        String displayName();

        /** Its MIME type, or null. */
        String mimeType();

        /** Its size in bytes as the sender declared it, or -1 when unknown. */
        long declaredSize();

        InputStream open() throws IOException;
    }

    private final File root;

    CogniaShareIntakeStore(File cacheDir) {
        this.root = new File(cacheDir, DIR);
    }

    static boolean isShareId(String value) {
        return value != null && SHARE_ID.matcher(value).matches();
    }

    File dirFor(String shareId) {
        if (!isShareId(shareId)) throw new IllegalArgumentException("invalid share id");
        return new File(root, shareId);
    }

    /**
     * Copy the sources into the share's directory and write its manifest last. Each item is
     * copied, or listed with the reason it was not: past {@link #MAX_ITEMS} copied items, larger
     * than {@link #MAX_ITEM_BYTES} (declared or counted while copying), or unreadable.
     */
    JSONObject intake(String shareId, List<? extends Source> sources, long now) throws IOException {
        return intake(shareId, sources, now, null);
    }

    /**
     * Copy the sources into the share's directory and write its manifest last, including any
     * accompanying title/text/url metadata so launcher cold-start recovery preserves them (P02).
     */
    JSONObject intake(
        String shareId,
        List<? extends Source> sources,
        long now,
        ShareMetadata metadata
    ) throws IOException {
        File dir = dirFor(shareId);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create the share directory");
        try {
            JSONArray items = new JSONArray();
            Set<String> names = new HashSet<>();
            int kept = 0;
            for (int index = 0; index < sources.size(); index++) {
                Source source = sources.get(index);
                String mimeType = normalizeMimeType(source.mimeType());
                String name = uniqueName(sanitizeName(source.displayName(), index, mimeType), names);
                JSONObject item = new JSONObject().put("name", name).put("mimeType", mimeType);
                long declared = source.declaredSize();
                if (kept >= MAX_ITEMS) {
                    items.put(item.put("skipped", SKIPPED_TOO_MANY));
                    continue;
                }
                if (declared > MAX_ITEM_BYTES) {
                    items.put(item.put("skipped", SKIPPED_TOO_LARGE).put("size", declared));
                    continue;
                }
                File target = new File(dir, "item-" + index);
                try (InputStream in = source.open()) {
                    long size = copyAtMost(in, target, MAX_ITEM_BYTES);
                    if (size < 0) {
                        deleteQuietly(target);
                        items.put(item.put("skipped", SKIPPED_TOO_LARGE));
                        continue;
                    }
                    items.put(item.put("size", size).put("path", target.getAbsolutePath()));
                    kept++;
                } catch (IOException | RuntimeException error) {
                    // A provider that refuses to open (revoked grant, SecurityException, a
                    // rejected URI) costs this item, never the rest of the share.
                    deleteQuietly(target);
                    items.put(item.put("skipped", SKIPPED_UNREADABLE));
                }
            }
            JSONObject manifest = new JSONObject()
                .put("shareId", shareId)
                .put("createdAt", now)
                .put("items", items);
            if (metadata != null) {
                if (metadata.title != null) manifest.put("title", metadata.title);
                if (metadata.text != null) manifest.put("text", metadata.text);
                if (metadata.url != null) manifest.put("url", metadata.url);
            }
            writeAtomically(new File(dir, MANIFEST), manifest.toString());
            return manifest;
        } catch (JSONException error) {
            throw new IOException("cannot write the share manifest", error);
        }
    }

    /** {@code status} ready (with the manifest), interrupted (a copy that never finished) or missing. */
    JSONObject read(String shareId) {
        File dir = dirFor(shareId);
        File manifest = new File(dir, MANIFEST);
        try {
            if (manifest.isFile()) {
                JSONObject parsed = new JSONObject(readUtf8(manifest));
                return parsed.put("status", "ready");
            }
            return new JSONObject().put("status", dir.isDirectory() ? "interrupted" : "missing");
        } catch (IOException | JSONException error) {
            return status("interrupted");
        }
    }

    /** Delete a share's directory and everything in it. */
    void release(String shareId) {
        deleteRecursively(dirFor(shareId));
    }

    /**
     * Ready shares nobody released yet, oldest first, as {@code { shareId, createdAt }}. Shares
     * older than {@link #MAX_AGE_MS} are deleted instead, ready or not.
     */
    List<JSONObject> pending(long now, Set<String> copying) {
        List<JSONObject> ready = new ArrayList<>();
        File[] dirs = root.listFiles();
        if (dirs == null) return ready;
        for (File dir : dirs) {
            String shareId = dir.getName();
            if (!dir.isDirectory() || !isShareId(shareId) || copying.contains(shareId)) continue;
            if (now - dir.lastModified() > MAX_AGE_MS) {
                deleteRecursively(dir);
                continue;
            }
            JSONObject manifest = read(shareId);
            if (!"ready".equals(manifest.optString("status"))) continue;
            try {
                ready.add(new JSONObject()
                    .put("shareId", shareId)
                    .put("createdAt", manifest.optLong("createdAt", dir.lastModified())));
            } catch (JSONException ignored) {
                // put() on a fresh object with a string key and a long value does not fail.
            }
        }
        ready.sort((a, b) -> Long.compare(a.optLong("createdAt"), b.optLong("createdAt")));
        return ready;
    }

    /**
     * A file name safe to show and to hand the composer: no directories, no control or
     * reserved characters, no leading dots, at most {@link #MAX_NAME_LENGTH} characters with the
     * extension kept. Falls back to {@code shared-<n>} plus an extension for the MIME type.
     */
    static String sanitizeName(String raw, int index, String mimeType) {
        String name = raw == null ? "" : raw;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        StringBuilder clean = new StringBuilder(name.length());
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (c < 0x20 || c == 0x7f || "<>:\"|?*#%".indexOf(c) >= 0) continue;
            clean.append(c);
        }
        name = clean.toString().trim();
        while (name.startsWith(".")) name = name.substring(1).trim();
        while (name.endsWith(".")) name = name.substring(0, name.length() - 1).trim();
        if (name.isEmpty()) name = "shared-" + (index + 1) + extensionFor(mimeType);
        if (name.length() > MAX_NAME_LENGTH) {
            int dot = name.lastIndexOf('.');
            String extension = dot > 0 && name.length() - dot <= 10 ? name.substring(dot) : "";
            name = name.substring(0, MAX_NAME_LENGTH - extension.length()).trim() + extension;
        }
        return name;
    }

    /** {@code name}, or {@code name (2)}, {@code name (3)}… before the extension, unused in {@code taken}. */
    static String uniqueName(String name, Set<String> taken) {
        String candidate = name;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String extension = dot > 0 ? name.substring(dot) : "";
        for (int n = 2; taken.contains(candidate.toLowerCase(Locale.ROOT)); n++) {
            candidate = base + " (" + n + ")" + extension;
        }
        taken.add(candidate.toLowerCase(Locale.ROOT));
        return candidate;
    }

    static String normalizeMimeType(String raw) {
        if (raw == null) return "application/octet-stream";
        String value = raw.trim().toLowerCase(Locale.ROOT);
        int parameters = value.indexOf(';');
        if (parameters >= 0) value = value.substring(0, parameters).trim();
        return MIME.matcher(value).matches() && !value.contains("*") ? value : "application/octet-stream";
    }

    static String extensionFor(String mimeType) {
        switch (mimeType) {
            case "image/jpeg": return ".jpg";
            case "image/png": return ".png";
            case "image/gif": return ".gif";
            case "image/webp": return ".webp";
            case "image/heic": return ".heic";
            case "video/mp4": return ".mp4";
            case "video/quicktime": return ".mov";
            case "application/pdf": return ".pdf";
            case "text/plain": return ".txt";
            default: return "";
        }
    }

    /** Copy at most {@code limit} bytes; returns the size, or -1 when the stream had more. */
    static long copyAtMost(InputStream in, File target, long limit) throws IOException {
        long total = 0;
        byte[] buffer = new byte[64 * 1024];
        try (OutputStream out = new FileOutputStream(target)) {
            int read;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > limit) return -1;
                out.write(buffer, 0, read);
            }
        }
        return total;
    }

    private static JSONObject status(String value) {
        try {
            return new JSONObject().put("status", value);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    // java.nio.file needs API 26; the app supports 24.
    private static String readUtf8(File file) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        try (InputStream in = new FileInputStream(file)) {
            int read;
            while ((read = in.read(buffer)) != -1) bytes.write(buffer, 0, read);
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void writeAtomically(File file, String content) throws IOException {
        File temp = new File(file.getParentFile(), file.getName() + ".tmp");
        try (OutputStream out = new FileOutputStream(temp)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
        if (!temp.renameTo(file)) {
            deleteQuietly(temp);
            throw new IOException("cannot finish the share manifest");
        }
    }

    private static void deleteRecursively(File file) {
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteRecursively(child);
        }
        deleteQuietly(file);
    }

    private static void deleteQuietly(File file) {
        if (file.exists() && !file.delete()) file.deleteOnExit();
    }
}
