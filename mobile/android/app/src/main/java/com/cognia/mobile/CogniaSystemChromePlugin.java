package com.cognia.mobile;

import android.app.Activity;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Syncs the Android Activity Window and DecorView background with the resolved
 * web appearance theme.
 *
 * Capacitor 8's built-in {@code SystemBars} plugin pads the Activity
 * {@code DecorView} on Android WebView versions below 140 so web content sits
 * below the status bar. That top padding band paints the {@code DecorView}
 * window background (from {@code Theme.AppCompat.DayNight}, e.g. {@code #303030}
 * in OS night mode), obscuring {@code Window#setStatusBarColor}. When the user
 * picks Light mode inside Cognia while the phone is in OS Night mode, status
 * bar icons switch to dark against that dark charcoal DecorView strip unless
 * the DecorView background is repainted in lockstep.
 */
@CapacitorPlugin(name = "CogniaSystemChrome")
public class CogniaSystemChromePlugin extends Plugin {
    @PluginMethod
    public void setBackgroundColor(PluginCall call) {
        String raw = call.getString("color");
        Integer color = parseHexColor(raw);
        if (color == null) {
            call.reject("color must be a #RRGGBB or #AARRGGBB hex string");
            return;
        }
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("there is no active window");
            return;
        }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                call.reject("activity ended before painting window");
                return;
            }
            applyWindowBackground(activity.getWindow(), color);
            JSObject result = new JSObject();
            result.put("applied", true);
            call.resolve(result);
        });
    }

    /**
     * Pure hex parser (`#RRGGBB` or `#AARRGGBB`) so JVM unit tests can exercise
     * color validation without Android's {@code Color.parseColor} stub.
     */
    static Integer parseHexColor(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.length() != 7 && trimmed.length() != 9) return null;
        if (trimmed.charAt(0) != '#') return null;
        String hex = trimmed.substring(1);
        for (int i = 0; i < hex.length(); i++) {
            char ch = hex.charAt(i);
            boolean valid =
                (ch >= '0' && ch <= '9') ||
                (ch >= 'a' && ch <= 'f') ||
                (ch >= 'A' && ch <= 'F');
            if (!valid) return null;
        }
        long parsed = Long.parseLong(hex, 16);
        if (hex.length() == 6) {
            return (int) (0xFF000000L | parsed);
        }
        return (int) parsed;
    }

    /** Repaint the window and DecorView background on the main thread. */
    static void applyWindowBackground(Window window, int color) {
        if (window == null) return;
        View decorView = window.getDecorView();
        // View#setBackgroundDrawable copies the drawable's padding (0,0,0,0)
        // onto DecorView, wiping out Capacitor SystemBars' top/bottom inset
        // padding until the next insets pass. Snapshot and restore it inline
        // so content never jumps behind the status bar on theme switches.
        int padLeft = decorView != null ? decorView.getPaddingLeft() : 0;
        int padTop = decorView != null ? decorView.getPaddingTop() : 0;
        int padRight = decorView != null ? decorView.getPaddingRight() : 0;
        int padBottom = decorView != null ? decorView.getPaddingBottom() : 0;

        window.setBackgroundDrawable(new ColorDrawable(color));
        if (decorView != null) {
            decorView.setBackgroundColor(color);
            decorView.setPadding(padLeft, padTop, padRight, padBottom);
            decorView.requestApplyInsets();
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            setStatusBarColorDeprecated(window, color);
        }
    }

    @SuppressWarnings("deprecation")
    private static void setStatusBarColorDeprecated(Window window, int color) {
        window.setStatusBarColor(color);
    }
}
