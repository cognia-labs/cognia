package com.cognia.mobile;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Patterns;

import com.getcapacitor.BridgeActivity;

import java.util.List;
import java.util.UUID;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CogniaCrashPlugin.class);
        registerPlugin(CogniaDeviceServicesPlugin.class);
        registerPlugin(CogniaAppHandoffPlugin.class);
        registerPlugin(CogniaHuaweiPushPlugin.class);
        registerPlugin(CogniaPrivacyPlugin.class);
        registerPlugin(CogniaSystemChromePlugin.class);
        registerPlugin(CogniaShareIntakePlugin.class);
        // Cold start: rewrite before the Bridge captures the launch intent so
        // App.getLaunchUrl() / the boot-time appUrlOpen replay see the deeplink.
        rewriteShareIntent(getIntent());
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        // Warm start (launchMode=singleTask): rewrite before the Bridge fans the
        // intent out to plugins so the App plugin fires appUrlOpen with our URI.
        rewriteShareIntent(intent);
        super.onNewIntent(intent);
    }

    /**
     * Convert an ACTION_SEND / ACTION_SEND_MULTIPLE share-sheet intent into the
     * {@code cognia://share} deep link the web layer already routes
     * (lib/capacitor/deeplink.ts, host "share"). Capacitor's App plugin only
     * surfaces intents that carry a data URI — a share keeps its payload in
     * extras — so without this rewrite a share from another app opens Cognia
     * with the payload silently dropped.
     *
     * Text and links ride the deep link as before. Files never do: their copy
     * into the app's cache starts here, while this activity holds the sender's
     * read grant ({@link CogniaShareIntake}), and the link only says
     * {@code files=1} so the share screen asks {@code CogniaShareIntake.take}
     * for them by share id.
     *
     * Each share gets a fresh {@code shareId}. The rewritten intent is what the
     * Activity keeps across recreation, and recreation replays it as the launch
     * URL of a new web lifecycle; the id is what lets the web layer
     * (lib/capacitor/share-intent.ts) tell that replay from a new share of the
     * same text, so a share already sent does not open the share screen again.
     * A recreated Activity sees ACTION_VIEW here and keeps the original id.
     */
    private void rewriteShareIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return;
        }
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        boolean hasText = text != null && !text.trim().isEmpty();
        List<Uri> streams = CogniaShareIntake.streams(intent);
        if (!hasText && streams.isEmpty()) {
            return;
        }

        String shareId = UUID.randomUUID().toString();
        Uri.Builder deeplink = new Uri.Builder().scheme("cognia").authority("share");
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        String shareTitle = (subject != null && !subject.trim().isEmpty()) ? subject.trim() : null;
        String shareText = null;
        String shareUrl = null;
        if (hasText) {
            String trimmed = text.trim();
            if (Patterns.WEB_URL.matcher(trimmed).matches()) {
                shareUrl = trimmed;
                deeplink.appendQueryParameter("url", trimmed);
                if (shareTitle != null) {
                    // P02: Keep live deeplink and persisted manifest consistent
                    // (`title` = subject, `url` = link) so preview never duplicates it.
                    deeplink.appendQueryParameter("title", shareTitle);
                }
            } else {
                shareText = text;
                deeplink.appendQueryParameter("text", text);
                if (shareTitle != null && !shareTitle.equals(trimmed)) {
                    deeplink.appendQueryParameter("title", shareTitle);
                } else {
                    shareTitle = null;
                }
            }
        } else if (shareTitle != null) {
            deeplink.appendQueryParameter("title", shareTitle);
        }
        if (!streams.isEmpty()) {
            // P02: Persist accompanying title/text/url in the intake manifest so
            // cold-starting from the launcher icon recovers the full share.
            CogniaShareIntake.start(
                this,
                shareId,
                streams,
                intent.getType(),
                shareTitle,
                shareText,
                shareUrl
            );
            deeplink.appendQueryParameter("files", "1");
        }
        deeplink.appendQueryParameter("shareId", shareId);

        intent.setAction(Intent.ACTION_VIEW);
        intent.setData(deeplink.build());
    }
}
