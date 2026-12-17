// The test links the actual panel implementation into a disposable process.
// Its callback only records outcomes and cannot grant any operation.
#import <AppKit/AppKit.h>

extern void cognia_ax_consent_show(uint64_t, const char *, const char *, void (*)(uint64_t, bool));
extern void cognia_ax_consent_close(uint64_t);

static NSUInteger activations, keyChanges, foregroundChanges;
static NSUInteger approvals, denials, unexpectedReplies;
static pid_t foreground;

static void record(uint64_t request, bool allowed) {
    if (allowed) approvals++;
    if (request == 2 && !allowed) denials++;
    else unexpectedReplies++;
}

static void require(BOOL condition, const char *reason) {
    if (!condition) {
        fprintf(stderr, "window consent fixture failed: %s\n", reason);
        exit(1);
    }
}

static void checkForeground(void) {
    require(!NSApp.active && !NSApp.keyWindow && !NSApp.mainWindow, "test app became active");
    require(NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == foreground,
            "foreground changed");
    require(activations == 0 && keyChanges == 0 && foregroundChanges == 0,
            "transient activation or key window change");
}

static NSWindow *visiblePanel(void) {
    for (NSWindow *window in NSApp.windows) {
        if ([window isKindOfClass:NSPanel.class] && window.visible) return window;
    }
    return nil;
}

static void exercise(void) {
    checkForeground();
    cognia_ax_consent_show(1, "Cognia smoke test", "Test only · closes automatically", record);
    cognia_ax_consent_show(2, "Cognia smoke test", "Overlapping test request", record);
    cognia_ax_consent_close(2);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 700 * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
        checkForeground();
        NSWindow *panel = visiblePanel();
        require(panel != nil, "panel not shown or stale close hid the live request");
        require((panel.styleMask & NSWindowStyleMaskNonactivatingPanel) != 0,
                "panel is activating");
        require(!panel.canBecomeMainWindow && !panel.canBecomeKeyWindow, "panel may take focus");
        NSUInteger buttons = 0;
        for (NSView *view in panel.contentView.subviews) {
            if ([view isKindOfClass:NSButton.class] && ((NSButton *)view).enabled) buttons++;
        }
        require(buttons == 2, "both allow and deny must be available");
        require(denials == 1 && !approvals && !unexpectedReplies,
                "overlap was not denied or test prompt decided without input");
        cognia_ax_consent_close(1);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC),
                       dispatch_get_main_queue(), ^{
            checkForeground();
            require(!visiblePanel() && !approvals && !unexpectedReplies, "cancellation failed");
            printf("panel shown · overlap denied · cancelled · approvals=0 activations=0 keyChanges=0\n");
            exit(0);
        });
    });
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        require(argc == 2 && !strcmp(argv[1], "--consent-smoke"), "explicit flag required");
        foreground = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
        require(foreground > 0 && foreground != NSProcessInfo.processInfo.processIdentifier,
                "no independent foreground app");
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserverForName:NSApplicationDidBecomeActiveNotification object:nil
                            queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *event) {
            activations++;
        }];
        for (NSString *name in @[NSWindowDidBecomeMainNotification, NSWindowDidBecomeKeyNotification]) {
            [center addObserverForName:name object:nil queue:NSOperationQueue.mainQueue
                            usingBlock:^(__unused NSNotification *event) {
                keyChanges++;
            }];
        }
        [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:NSWorkspaceDidActivateApplicationNotification
              object:nil queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *event) {
            foregroundChanges++;
        }];
        [center addObserverForName:NSApplicationDidFinishLaunchingNotification object:NSApp
              queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *event) {
            dispatch_async(dispatch_get_main_queue(), ^{ exercise(); });
        }];
        [NSApp run];
        return 1;
    }
}
