package com.cognia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.webkit.WebView;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleCallback;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitor;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import com.capacitorjs.plugins.app.AppPlugin;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.WebViewListener;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class CogniaShareIntentTest {
    private static final String APP_ID = "com.cognia.mobile";
    private static final String EXTRA_TEST_ID = APP_ID + ".test.owner";
    private static final String TEXT = "  R&D + 50% #1\n第二行?title=other&url=value  ";
    private static final String URL = "https://example.org/brief?part=1&topic=a%2Bb#notes";
    private final Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
    private final Context context = instrumentation.getTargetContext();
    private final String testId = UUID.randomUUID().toString();

    private Intent share(String text, String subject) {
        return new Intent(Intent.ACTION_SEND)
            .setPackage(context.getPackageName())
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text)
            .putExtra(Intent.EXTRA_SUBJECT, subject)
            .putExtra(EXTRA_TEST_ID, testId);
    }

    @Test
    public void shareSheetResolvesTextToCognia() {
        assertEquals(APP_ID, context.getPackageName());
        ResolveInfo target = context.getPackageManager().resolveActivity(
            share(TEXT, "Launch"), PackageManager.MATCH_DEFAULT_ONLY
        );
        assertNotNull(target);
        assertEquals(APP_ID, target.activityInfo.packageName);
        assertEquals(MainActivity.class.getName(), target.activityInfo.name);
        assertTrue(target.activityInfo.exported);
        assertEquals(ActivityInfo.LAUNCH_SINGLE_TASK, target.activityInfo.launchMode);
    }

    private static AppPlugin app(MainActivity activity) {
        assertNotNull(activity.getBridge());
        assertNotNull(activity.getBridge().getPlugin("App"));
        return (AppPlugin) activity.getBridge().getPlugin("App").getInstance();
    }

    private static Uri launchUrl(MainActivity activity) {
        assertEquals(Intent.ACTION_VIEW, activity.getIntent().getAction());
        AppPlugin plugin = app(activity);
        assertNotNull("Bridge did not capture the launch URL", activity.getBridge().getIntentUri());
        AtomicReference<String> result = new AtomicReference<>();
        plugin.getLaunchUrl(new PluginCall(null, "App", "launch", "getLaunchUrl", new JSObject()) {
            @Override
            public void resolve(JSObject data) {
                result.set(data.optString("url"));
            }
        });
        assertNotNull("App.getLaunchUrl did not return the share", result.get());
        Uri link = Uri.parse(result.get());
        assertEquals(activity.getIntent().getData(), link);
        return link;
    }

    private static String assertShare(Uri link, String text, String url, String title) {
        assertEquals("cognia", link.getScheme());
        assertEquals("share", link.getAuthority());
        assertEquals(text, link.getQueryParameter("text"));
        assertEquals(url, link.getQueryParameter("url"));
        assertEquals(title, link.getQueryParameter("title"));
        assertNull(link.getQueryParameter("files"));
        assertNull(link.getFragment());
        String id = link.getQueryParameter("shareId");
        assertTrue("Missing or invalid shareId", CogniaShareIntakeStore.isShareId(id));
        return id;
    }

    private static BlockingQueue<String> watchShares(MainActivity activity, Uri original) throws Exception {
        BlockingQueue<String> opened = new LinkedBlockingQueue<>();
        JSObject args = new JSObject().put("eventName", "appUrlOpen");
        PluginCall listener = new PluginCall(null, "App", "warm", "addListener", args) {
            @Override
            public void resolve(JSObject data) {
                opened.add(data.optString("url"));
            }
        };
        AppPlugin plugin = app(activity);
        FutureTask<Void> subscribe = new FutureTask<>(() -> plugin.addListener(listener), null);
        activity.getBridge().execute(subscribe);
        subscribe.get(5, TimeUnit.SECONDS);
        String replay = opened.poll();
        if (replay != null) assertEquals(original.toString(), replay);
        return opened;
    }

    private String shareUrl(MainActivity activity, BlockingQueue<String> opened) throws InterruptedException {
        assertNull("Unexpected duplicate appUrlOpen", opened.poll());
        instrumentation.runOnMainSync(() -> activity.startActivity(share("  " + URL + "  ", "  Release #2  ")));
        String event = opened.poll(5, TimeUnit.SECONDS);
        assertNotNull("App.appUrlOpen did not deliver the warm share", event);
        return assertShare(Uri.parse(event), null, URL, "Release #2");
    }

    @Test
    public void coldShareSurvivesRecreationAndIdenticalWarmSharesGetFreshIds() throws Exception {
        ActivityLifecycleMonitor monitor = ActivityLifecycleMonitorRegistry.getInstance();
        BlockingQueue<MainActivity> launches = new LinkedBlockingQueue<>();
        AtomicReference<MainActivity> current = new AtomicReference<>();
        CountDownLatch pageLoaded = new CountDownLatch(1);
        CountDownLatch finished = new CountDownLatch(1);
        // ActivityScenario matches the original action and data, both rewritten by onCreate.
        ActivityLifecycleCallback lifecycle = (activity, stage) -> {
            if (!(activity instanceof MainActivity)
                || !testId.equals(activity.getIntent().getStringExtra(EXTRA_TEST_ID))) return;
            MainActivity main = (MainActivity) activity;
            if (stage == Stage.CREATED && current.get() != null) {
                // Capacitor clears every plugin listener when the recreated WebView starts loading.
                main.getBridge().addWebViewListener(new WebViewListener() {
                    @Override
                    public void onPageLoaded(WebView view) {
                        pageLoaded.countDown();
                    }
                });
            } else if (stage == Stage.RESUMED && current.getAndSet(main) != main) {
                launches.add(main);
            } else if (stage == Stage.DESTROYED && activity == current.get() && activity.isFinishing()) {
                finished.countDown();
            }
        };
        monitor.addLifecycleCallback(lifecycle);
        try {
            context.startActivity(share(TEXT, "  Launch + R&D  ").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            MainActivity first = launches.poll(30, TimeUnit.SECONDS);
            assertNotNull("Cognia did not resume after ACTION_SEND", first);
            Uri original = launchUrl(first);
            String coldId = assertShare(original, TEXT, null, "Launch + R&D");

            instrumentation.runOnMainSync(first::recreate);
            MainActivity recreated = launches.poll(10, TimeUnit.SECONDS);
            assertNotNull("Cognia did not resume after recreation", recreated);
            assertNotSame(first, recreated);
            assertEquals(original, launchUrl(recreated));

            assertTrue("Recreated WebView did not load", pageLoaded.await(30, TimeUnit.SECONDS));
            BlockingQueue<String> opened = watchShares(recreated, original);
            String firstUrlId = shareUrl(recreated, opened);
            String secondUrlId = shareUrl(recreated, opened);
            assertNotEquals(coldId, firstUrlId);
            assertNotEquals(coldId, secondUrlId);
            assertNotEquals(firstUrlId, secondUrlId);
        } finally {
            try {
                MainActivity active = current.get();
                if (active != null && !active.isDestroyed()) {
                    instrumentation.runOnMainSync(active::finish);
                    assertTrue("Share activity did not close", finished.await(5, TimeUnit.SECONDS));
                }
            } finally {
                monitor.removeLifecycleCallback(lifecycle);
            }
        }
    }
}
