package com.cognia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import android.view.WindowManager;
import androidx.appcompat.app.AppCompatActivity;
import androidx.test.core.app.ActivityScenario;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.junit.Test;

public class CogniaPrivacyPluginTest {
    private static boolean isSecure(AppCompatActivity activity) {
        int flags = activity.getWindow().getAttributes().flags;
        return (flags & WindowManager.LayoutParams.FLAG_SECURE) != 0;
    }

    private static final class Recorded {
        JSObject resolved;
        String rejected;
    }

    private static Recorded call(CogniaPrivacyPlugin plugin, JSObject data) {
        Recorded recorded = new Recorded();
        PluginCall call = new PluginCall(null, "CogniaPrivacy", "test", "setSensitive", data) {
            @Override
            public void resolve(JSObject result) {
                recorded.resolved = result;
            }

            @Override
            public void reject(String message) {
                recorded.rejected = message;
            }
        };
        plugin.setSensitive(call);
        return recorded;
    }

    @Test
    public void setsAndClearsFlagSecureOnTheActivityWindow() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                CogniaPrivacyPlugin plugin = new CogniaPrivacyPlugin() {
                    @Override
                    public AppCompatActivity getActivity() {
                        return activity;
                    }
                };

                Recorded on = call(plugin, new JSObject().put("on", true));
                assertNotNull(on.resolved);
                assertEquals(true, on.resolved.getBool("sensitive"));
                assertEquals(true, isSecure(activity));

                Recorded off = call(plugin, new JSObject().put("on", false));
                assertEquals(false, off.resolved.getBool("sensitive"));
                assertEquals(false, isSecure(activity));

                Recorded missing = call(plugin, new JSObject());
                assertNull(missing.resolved);
                assertEquals("on is required", missing.rejected);
                assertEquals(false, isSecure(activity));
            });
        }
        assertEquals("CogniaPrivacy", CogniaPrivacyPlugin.class.getAnnotation(CapacitorPlugin.class).name());
    }
}
