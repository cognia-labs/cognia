package com.cognia.mobile;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.HashSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Hands the files of a system share to the share screen (lib/capacitor/share-intake.ts, F6).
 *
 * - {@code take({ shareId })} waits for the copy {@link MainActivity} started, then returns the
 *   manifest with {@code status: "ready"}, or {@code "copying"} (still running after the wait),
 *   {@code "interrupted"} (the process died mid-copy) or {@code "missing"} (released or expired).
 * - {@code release({ shareId })} deletes the copies. The web side calls it only once the files
 *   are in a draft, or when the person dismisses the share.
 * - {@code pending()} lists ready shares nobody released, so a share abandoned when the app was
 *   swiped away opens again on the next launch; expired ones are deleted.
 *
 * Every call runs off the plugin thread: a copy of a few large files takes seconds.
 */
@CapacitorPlugin(name = "CogniaShareIntake")
public class CogniaShareIntakePlugin extends Plugin {
    static final long TAKE_WAIT_MS = 15_000;

    private final ExecutorService worker = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "cognia-share-intake-plugin");
        thread.setDaemon(true);
        return thread;
    });

    @PluginMethod
    public void take(PluginCall call) {
        String shareId = call.getString("shareId");
        if (!CogniaShareIntakeStore.isShareId(shareId)) {
            call.reject("invalid shareId");
            return;
        }
        worker.execute(() -> {
            if (!CogniaShareIntake.awaitCopy(shareId, TAKE_WAIT_MS)) {
                call.resolve(new JSObject().put("status", "copying"));
                return;
            }
            resolveJson(call, CogniaShareIntake.store(getContext()).read(shareId));
        });
    }

    @PluginMethod
    public void release(PluginCall call) {
        String shareId = call.getString("shareId");
        if (!CogniaShareIntakeStore.isShareId(shareId)) {
            call.reject("invalid shareId");
            return;
        }
        worker.execute(() -> {
            // A release that races a running copy waits for it, or the copy would recreate files.
            CogniaShareIntake.awaitCopy(shareId, TAKE_WAIT_MS);
            CogniaShareIntake.store(getContext()).release(shareId);
            call.resolve();
        });
    }

    @PluginMethod
    public void pending(PluginCall call) {
        worker.execute(() -> {
            JSArray shares = new JSArray();
            for (JSONObject share : CogniaShareIntake.store(getContext())
                .pending(System.currentTimeMillis(), new HashSet<>(CogniaShareIntake.copying()))) {
                shares.put(share);
            }
            call.resolve(new JSObject().put("shares", shares));
        });
    }

    private static void resolveJson(PluginCall call, JSONObject json) {
        try {
            call.resolve(JSObject.fromJSONObject(json));
        } catch (JSONException error) {
            call.reject("the share manifest is unreadable", error);
        }
    }
}
