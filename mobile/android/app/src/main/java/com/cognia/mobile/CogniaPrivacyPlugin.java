package com.cognia.mobile;

import android.app.Activity;
import android.view.Window;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Keeps a screen that shows a secret out of screenshots, screen recordings and the recents
 * thumbnail (lib/capacitor/privacy-screen.ts, F23): a recovery key, a backup passphrase,
 * provider keys, the unlock screen, a pairing invitation. The web layer keeps one reference
 * count across its sensitive screens and sends the result here, so the window is secure
 * exactly while at least one of them is shown.
 *
 * FLAG_SECURE rather than Activity#setRecentsScreenshotEnabled: the latter (API 33+) only
 * blanks the recents thumbnail, and these screens also refuse screenshots and recordings.
 * Copy and Download on those screens stay the ways to keep a recovery key.
 */
@CapacitorPlugin(name = "CogniaPrivacy")
public class CogniaPrivacyPlugin extends Plugin {
    @PluginMethod
    public void setSensitive(PluginCall call) {
        Boolean on = call.getBoolean("on");
        if (on == null) {
            call.reject("on is required");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("there is no activity window to protect");
            return;
        }
        activity.runOnUiThread(() -> {
            apply(activity.getWindow(), on);
            JSObject result = new JSObject();
            result.put("sensitive", on);
            call.resolve(result);
        });
    }

    /** Set or clear FLAG_SECURE on the window. Main thread only. */
    static void apply(Window window, boolean sensitive) {
        if (sensitive) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
    }
}
