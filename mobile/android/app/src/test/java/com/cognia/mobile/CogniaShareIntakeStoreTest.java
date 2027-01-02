package com.cognia.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class CogniaShareIntakeStoreTest {
    @Rule
    public TemporaryFolder cache = new TemporaryFolder();

    private static final String SHARE = "3f2b8c1e-0000-4000-8000-000000000001";

    private static final class Fake implements CogniaShareIntakeStore.Source {
        final String name;
        final String type;
        final long declared;
        final byte[] bytes;
        final boolean fails;
        int opened;

        Fake(String name, String type, long declared, byte[] bytes, boolean fails) {
            this.name = name;
            this.type = type;
            this.declared = declared;
            this.bytes = bytes;
            this.fails = fails;
        }

        static Fake of(String name, String type, int size) {
            return new Fake(name, type, size, new byte[size], false);
        }

        @Override public String displayName() { return name; }
        @Override public String mimeType() { return type; }
        @Override public long declaredSize() { return declared; }

        @Override
        public InputStream open() throws IOException {
            opened++;
            if (fails) throw new SecurityException("grant revoked");
            return new ByteArrayInputStream(bytes);
        }
    }

    private CogniaShareIntakeStore store() {
        return new CogniaShareIntakeStore(cache.getRoot());
    }

    @Test
    public void copiesItemsUnderFixedNamesAndWritesTheManifestLast() throws Exception {
        byte[] photo = "jpeg bytes".getBytes("UTF-8");
        List<Fake> sources = Arrays.asList(
            new Fake("../../Photo.jpg", "IMAGE/JPEG; q=1", photo.length, photo, false),
            Fake.of("notes.pdf", "application/pdf", 3));
        JSONObject manifest = store().intake(SHARE, sources, 42L);

        assertEquals(SHARE, manifest.getString("shareId"));
        assertEquals(42L, manifest.getLong("createdAt"));
        JSONArray items = manifest.getJSONArray("items");
        assertEquals(2, items.length());
        JSONObject first = items.getJSONObject(0);
        assertEquals("Photo.jpg", first.getString("name"));
        assertEquals("image/jpeg", first.getString("mimeType"));
        assertEquals(photo.length, first.getLong("size"));
        File copied = new File(first.getString("path"));
        assertEquals(new File(store().dirFor(SHARE), "item-0"), copied);
        assertArrayEquals(photo, Files.readAllBytes(copied.toPath()));

        JSONObject read = store().read(SHARE);
        assertEquals("ready", read.getString("status"));
        assertEquals(2, read.getJSONArray("items").length());
    }

    @Test
    public void listsWhatItLeftOutAndWhy() throws Exception {
        long limit = CogniaShareIntakeStore.MAX_ITEM_BYTES;
        Fake declaredTooLarge = new Fake("big.mov", "video/quicktime", limit + 1, new byte[0], false);
        // The provider under-declares: the copy counts the bytes and stops past the limit.
        Fake countedTooLarge = new Fake("liar.mp4", "video/mp4", 10, new byte[(int) limit + 1], false);
        Fake unreadable = new Fake("gone.png", "image/png", 4, new byte[4], true);
        List<Fake> sources = new ArrayList<>(Arrays.asList(declaredTooLarge, countedTooLarge, unreadable));
        for (int i = 0; i < CogniaShareIntakeStore.MAX_ITEMS + 1; i++) sources.add(Fake.of("p" + i + ".png", "image/png", 1));

        JSONArray items = store().intake(SHARE, sources, 1L).getJSONArray("items");

        assertEquals("too_large", items.getJSONObject(0).getString("skipped"));
        assertEquals(limit + 1, items.getJSONObject(0).getLong("size"));
        assertEquals(0, declaredTooLarge.opened);
        assertEquals("too_large", items.getJSONObject(1).getString("skipped"));
        assertFalse(new File(store().dirFor(SHARE), "item-1").exists());
        assertEquals("unreadable", items.getJSONObject(2).getString("skipped"));
        int kept = 0;
        for (int i = 3; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            if (item.has("path")) kept++;
            else assertEquals("too_many", item.getString("skipped"));
        }
        assertEquals(CogniaShareIntakeStore.MAX_ITEMS, kept);
        assertEquals(0, sources.get(sources.size() - 1).opened);
    }

    @Test
    public void tellsAnInterruptedCopyFromAReleasedShare() throws Exception {
        CogniaShareIntakeStore store = store();
        assertEquals("missing", store.read(SHARE).getString("status"));
        assertTrue(store.dirFor(SHARE).mkdirs());
        assertEquals("interrupted", store.read(SHARE).getString("status"));

        store.intake(SHARE, Collections.singletonList(Fake.of("a.txt", "text/plain", 2)), 5L);
        store.release(SHARE);
        assertFalse(store.dirFor(SHARE).exists());
        assertEquals("missing", store.read(SHARE).getString("status"));
    }

    @Test
    public void pendingListsReadySharesAndDropsExpiredOnes() throws Exception {
        CogniaShareIntakeStore store = store();
        String older = "3f2b8c1e-0000-4000-8000-000000000002";
        String expired = "3f2b8c1e-0000-4000-8000-000000000003";
        String running = "3f2b8c1e-0000-4000-8000-000000000004";
        long now = 10L * CogniaShareIntakeStore.MAX_AGE_MS;
        store.intake(SHARE, Collections.singletonList(Fake.of("a.txt", "text/plain", 1)), now - 5);
        store.intake(older, Collections.singletonList(Fake.of("b.txt", "text/plain", 1)), now - 9);
        store.intake(expired, Collections.singletonList(Fake.of("c.txt", "text/plain", 1)), 0);
        assertTrue(store.dirFor(expired).setLastModified(now - CogniaShareIntakeStore.MAX_AGE_MS - 1));
        assertTrue(store.dirFor(running).mkdirs());
        assertTrue(new File(cache.getRoot(), CogniaShareIntakeStore.DIR + "/not-a-share!").mkdirs());

        Set<String> copying = new HashSet<>(Collections.singletonList(running));
        List<JSONObject> pending = store.pending(now, copying);

        assertEquals(2, pending.size());
        assertEquals(older, pending.get(0).getString("shareId"));
        assertEquals(SHARE, pending.get(1).getString("shareId"));
        assertFalse(store.dirFor(expired).exists());
        assertTrue(store.dirFor(running).exists());
    }

    @Test
    public void namesAreSafeToShowAndUniqueWithinAShare() {
        assertEquals("passwd", CogniaShareIntakeStore.sanitizeName("/etc/passwd", 0, "text/plain"));
        assertEquals("evil.txt", CogniaShareIntakeStore.sanitizeName("..\\..\\evil.txt", 0, "text/plain"));
        assertEquals("ab.png", CogniaShareIntakeStore.sanitizeName("a\u0000<b>.png", 0, "image/png"));
        assertEquals("hidden", CogniaShareIntakeStore.sanitizeName("...hidden...", 0, "text/plain"));
        assertEquals("shared-3.jpg", CogniaShareIntakeStore.sanitizeName("  ", 2, "image/jpeg"));
        assertEquals("shared-1", CogniaShareIntakeStore.sanitizeName(null, 0, "application/x-thing"));
        String longName = new String(new char[200]).replace('\0', 'x') + ".pdf";
        String clipped = CogniaShareIntakeStore.sanitizeName(longName, 0, "application/pdf");
        assertEquals(120, clipped.length());
        assertTrue(clipped.endsWith(".pdf"));

        Set<String> taken = new HashSet<>();
        assertEquals("IMG.jpg", CogniaShareIntakeStore.uniqueName("IMG.jpg", taken));
        assertEquals("img (2).jpg", CogniaShareIntakeStore.uniqueName("img.jpg", taken));
        assertEquals("IMG (3).jpg", CogniaShareIntakeStore.uniqueName("IMG.jpg", taken));
    }

    @Test
    public void mimeTypesAreConcreteOrOctetStream() {
        assertEquals("image/png", CogniaShareIntakeStore.normalizeMimeType(" Image/PNG "));
        assertEquals("text/plain", CogniaShareIntakeStore.normalizeMimeType("text/plain; charset=utf-8"));
        assertEquals("application/octet-stream", CogniaShareIntakeStore.normalizeMimeType("image/*"));
        assertEquals("application/octet-stream", CogniaShareIntakeStore.normalizeMimeType(null));
        assertEquals("application/octet-stream", CogniaShareIntakeStore.normalizeMimeType("../x"));
    }

    @Test
    public void shareIdsAreTheShellsOwn() {
        assertTrue(CogniaShareIntakeStore.isShareId(SHARE));
        assertFalse(CogniaShareIntakeStore.isShareId("../../files"));
        assertFalse(CogniaShareIntakeStore.isShareId("short"));
        assertFalse(CogniaShareIntakeStore.isShareId(null));
    }

    @Test
    public void readsOnlyContentStreamsOtherAppsServe() {
        String pkg = "com.cognia.mobile";
        assertTrue(CogniaShareIntake.isReadable("content", "com.android.providers.media.documents", pkg));
        assertTrue(CogniaShareIntake.isReadable("content", "10@media", pkg));
        assertFalse(CogniaShareIntake.isReadable("file", null, pkg));
        assertFalse(CogniaShareIntake.isReadable("content", "com.cognia.mobile.fileprovider", pkg));
        assertFalse(CogniaShareIntake.isReadable("content", "0@com.cognia.mobile.fileprovider", pkg));
        assertFalse(CogniaShareIntake.isReadable("content", pkg, pkg));
        assertFalse(CogniaShareIntake.isReadable("content", null, pkg));
    }

    @Test
    public void persistsOptionalTitleTextAndUrlInManifestForColdStartRecovery() throws Exception {
        CogniaShareIntakeStore store = store();
        CogniaShareIntakeStore.ShareMetadata meta = new CogniaShareIntakeStore.ShareMetadata(
            "  Trip Receipt  ",
            "Log this expense",
            "https://example.com/receipt/1"
        );
        JSONObject written = store.intake(
            SHARE,
            Collections.singletonList(Fake.of("receipt.png", "image/png", 4)),
            100L,
            meta
        );
        assertEquals("Trip Receipt", written.getString("title"));
        assertEquals("Log this expense", written.getString("text"));
        assertEquals("https://example.com/receipt/1", written.getString("url"));

        JSONObject read = store.read(SHARE);
        assertEquals("ready", read.getString("status"));
        assertEquals("Trip Receipt", read.getString("title"));
        assertEquals("Log this expense", read.getString("text"));
        assertEquals("https://example.com/receipt/1", read.getString("url"));
    }

    @Test
    public void finishingOneShareKeepsAnIdenticalReshareAvailableAfterRestart() throws Exception {
        String repeated = "3f2b8c1e-0000-4000-8000-000000000002";
        String url = "https://example.org/brief?part=1&topic=a%2Bb#notes";
        CogniaShareIntakeStore.ShareMetadata metadata =
            new CogniaShareIntakeStore.ShareMetadata("  Release #2  ", null, url);
        byte[] bytes = "R&D + 50%\n第二行".getBytes("UTF-8");
        List<Fake> files = Collections.singletonList(
            new Fake("notes.txt", "text/plain", bytes.length, bytes, false)
        );
        CogniaShareIntakeStore sender = store();
        long now = System.currentTimeMillis();
        sender.intake(SHARE, files, now - 1, metadata);
        sender.intake(repeated, files, now, metadata);
        sender.release(SHARE);

        CogniaShareIntakeStore reopened = store();
        List<JSONObject> pending = reopened.pending(now, Collections.emptySet());
        assertEquals(1, pending.size());
        assertEquals(repeated, pending.get(0).getString("shareId"));
        assertEquals("missing", reopened.read(SHARE).getString("status"));
        JSONObject ready = reopened.read(repeated);
        assertEquals("ready", ready.getString("status"));
        assertEquals("Release #2", ready.getString("title"));
        assertEquals(url, ready.getString("url"));
        assertFalse(ready.has("text"));
        JSONObject item = ready.getJSONArray("items").getJSONObject(0);
        assertArrayEquals(bytes, Files.readAllBytes(new File(item.getString("path")).toPath()));
    }
}
