// Local approvals for strict window operations. No WebView, session grant,
// companion event, screen capture or application activation participates.
#import <AppKit/AppKit.h>

typedef void (*CogniaWindowReply)(uint64_t, bool);

@interface CogniaWindowApproval : NSPanel
@property(nonatomic) uint64_t requestID;
@property(nonatomic) CogniaWindowReply reply;
@end

// Accessed only on AppKit's main queue.
static CogniaWindowApproval *currentApproval;

@implementation CogniaWindowApproval
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }

- (void)decide:(NSButton *)sender {
    if (currentApproval != self) return;
    [self orderOut:nil];
    self.reply(self.requestID, sender.tag == 1);
    currentApproval = nil;
}
@end

bool cognia_ax_consent_chinese(void) {
    @autoreleasepool {
        return [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"];
    }
}

// Inputs are copied before returning to Rust. The callback has static lifetime
// and looks up the exact request ID, so a late click cannot resolve a new call.
void cognia_ax_consent_show(uint64_t requestID, const char *target, const char *action,
                            CogniaWindowReply reply) {
    @autoreleasepool {
        NSString *name = [NSString stringWithUTF8String:target];
        NSString *detail = [NSString stringWithUTF8String:action];
        dispatch_async(dispatch_get_main_queue(), ^{
            NSScreen *screen = NSScreen.mainScreen;
            if (!screen || !name || !detail || currentApproval) {
                reply(requestID, false);
                return;
            }
            BOOL zh = cognia_ax_consent_chinese();
            NSRect space = screen.visibleFrame;
            NSRect frame = NSMakeRect(NSMaxX(space) - 446, NSMaxY(space) - 166, 430, 150);
            if (NSPointInRect(NSEvent.mouseLocation, NSInsetRect(frame, -12, -12))) {
                frame.origin.x = NSMinX(space) + 16;
            }
            CogniaWindowApproval *panel = [[CogniaWindowApproval alloc]
                initWithContentRect:frame
                styleMask:NSWindowStyleMaskNonactivatingPanel | NSWindowStyleMaskBorderless
                backing:NSBackingStoreBuffered defer:NO];
            if (!panel) {
                reply(requestID, false);
                return;
            }
            panel.requestID = requestID;
            panel.reply = reply;
            panel.level = NSFloatingWindowLevel;
            panel.becomesKeyOnlyIfNeeded = YES;
            panel.hidesOnDeactivate = NO;
            panel.releasedWhenClosed = NO;
            panel.hasShadow = YES;
            panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                                       NSWindowCollectionBehaviorFullScreenAuxiliary;
            NSString *title = zh ? @"Cognia · 后台窗口授权" : @"Cognia · Background window";
            NSTextField *header = [NSTextField labelWithString:title];
            header.frame = NSMakeRect(16, 112, 398, 23);
            header.font = [NSFont boldSystemFontOfSize:15];
            [panel.contentView addSubview:header];
            NSTextField *app = [NSTextField labelWithString:name];
            app.frame = NSMakeRect(16, 85, 398, 21);
            app.lineBreakMode = NSLineBreakByTruncatingMiddle;
            [panel.contentView addSubview:app];
            NSTextField *verb = [NSTextField labelWithString:detail];
            verb.frame = NSMakeRect(16, 60, 398, 21);
            [panel.contentView addSubview:verb];
            NSButton *deny = [NSButton buttonWithTitle:zh ? @"拒绝" : @"Deny"
                                                target:panel action:@selector(decide:)];
            NSButton *allow = [NSButton buttonWithTitle:zh ? @"仅允许本次" : @"Allow once"
                                                 target:panel action:@selector(decide:)];
            deny.frame = NSMakeRect(160, 12, 120, 34);
            allow.frame = NSMakeRect(280, 12, 136, 34);
            allow.tag = 1;
            allow.enabled = NO;
            [panel.contentView addSubview:deny];
            [panel.contentView addSubview:allow];
            currentApproval = panel;
            [panel orderFrontRegardless];
            // Do not accept the click that triggered the original request.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 350 * NSEC_PER_MSEC),
                           dispatch_get_main_queue(), ^{
                if (currentApproval == panel) allow.enabled = YES;
            });
        });
    }
}

void cognia_ax_consent_close(uint64_t requestID) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (currentApproval.requestID != requestID) return;
        [currentApproval orderOut:nil];
        currentApproval = nil;
    });
}
