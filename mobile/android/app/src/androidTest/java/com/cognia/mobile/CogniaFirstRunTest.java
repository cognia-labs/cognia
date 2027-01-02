package com.cognia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.UiAutomation;
import android.content.Intent;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import org.junit.Test;

public class CogniaFirstRunTest {
    private final UiAutomation ui = InstrumentationRegistry.getInstrumentation().getUiAutomation();
    private final ArrayBlockingQueue<Boolean> changed = new ArrayBlockingQueue<>(1);

    private static AccessibilityNodeInfo find(AccessibilityNodeInfo node, Predicate<AccessibilityNodeInfo> match) {
        if (node == null || !"com.cognia.mobile".equals(String.valueOf(node.getPackageName()))) return null;
        if (match.test(node)) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo found = find(node.getChild(i), match);
            if (found != null) return found;
        }
        return null;
    }

    private AccessibilityNodeInfo await(String label, Predicate<AccessibilityNodeInfo> match) throws InterruptedException {
        long deadline = SystemClock.uptimeMillis() + 30_000;
        do {
            AccessibilityNodeInfo node = find(ui.getRootInActiveWindow(), match);
            if (node != null) return node;
            changed.poll(Math.min(1000, deadline - SystemClock.uptimeMillis()), TimeUnit.MILLISECONDS);
        } while (SystemClock.uptimeMillis() < deadline);
        throw new AssertionError("Cognia did not show " + label);
    }

    private AccessibilityNodeInfo named(String label) throws InterruptedException {
        return await(label, node -> label.equals(String.valueOf(node.getText()))
            || label.equals(String.valueOf(node.getContentDescription())));
    }

    private void choose(String label) throws InterruptedException {
        choose(label, node -> label.equals(String.valueOf(node.getText())));
    }

    private void choose(String label, Predicate<AccessibilityNodeInfo> match) throws InterruptedException {
        Predicate<AccessibilityNodeInfo> target = node -> node.isEnabled() && node.isClickable() && match.test(node);
        AccessibilityNodeInfo button = await(label, target);
        if (!button.isVisibleToUser()) {
            button.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId());
            button = await(label, node -> node.isVisibleToUser() && target.test(node));
        }
        assertTrue("Cannot activate " + label, button.performAction(AccessibilityNodeInfo.ACTION_CLICK));
    }

    private void assertDraft() throws InterruptedException {
        AccessibilityNodeInfo draft = await("the Inbox draft", node -> node.isEditable()
            && String.valueOf(node.getText()).contains("Salt & sea"));
        assertEquals("Field notes\nSalt & sea", String.valueOf(draft.getText()));
    }

    @Test
    public void offlineShareDraftSurvivesActivityRelaunch() throws Exception {
        ui.setOnAccessibilityEventListener(event -> changed.offer(true));
        try {
            try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
                choose("Continue offline");
                named("Pair with a desktop");
                assertFalse(named("I'll configure it myself").isEnabled());
                choose("Use my own key");
                choose("I'll configure it myself");
                choose("Continue");
                AccessibilityNodeInfo starter = await("the starter task", node ->
                    String.valueOf(node.getText()).startsWith("Summarize a web page"));
                assertFalse(starter.isEnabled());
                choose("Skip for now");
                named("Conversations");

                scenario.onActivity(activity -> activity.startActivity(new Intent(Intent.ACTION_SEND)
                    .setPackage(activity.getPackageName())
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_SUBJECT, "Field notes")
                    .putExtra(Intent.EXTRA_TEXT, "Salt & sea")));
                named("TITLE\nField notes");
                named("RECEIVED TEXT\nSalt & sea");
                choose("Inbox draft");
                assertDraft();
            }
            try (ActivityScenario<MainActivity> reopened = ActivityScenario.launch(MainActivity.class)) {
                named("Conversations");
                choose("Open navigation");
                choose("the saved Field notes conversation", node ->
                    String.valueOf(node.getText()).startsWith("Field notes "));
                assertDraft();
            }
        } finally {
            ui.setOnAccessibilityEventListener(null);
        }
    }
}
