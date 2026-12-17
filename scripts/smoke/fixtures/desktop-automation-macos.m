#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#include <string.h>

// Disposable external apps are required to observe actual OS input recipients.
// The in-app E2E bridge cannot supply an independent spectator window.
static NSString *statePath;
static NSString *commandPath;

@interface FixtureDelegate : NSObject <NSApplicationDelegate, NSTextFieldDelegate, NSWindowDelegate>
@property NSMutableArray<NSWindow *> *windows;
@property NSMutableArray<NSTextField *> *fields;
@property NSMutableArray<NSNumber *> *clicks;
@property NSString *lastCommand;
@property BOOL interruptClicks;
- (void)save;
@end

@implementation FixtureDelegate
- (void)save {
  NSMutableArray *windows = [NSMutableArray new];
  double height = CGDisplayBounds(CGMainDisplayID()).size.height;
  for (NSUInteger index = 0; index < self.windows.count; index++) {
    NSWindow *window = self.windows[index];
    NSRect frame = window.frame;
    NSArray *windowInfo = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)window.windowNumber));
    [windows addObject:@{
      @"title": window.title,
      @"nativeWindowId": @(window.windowNumber),
      @"cgWindow": windowInfo.firstObject ?: @{},
      @"frame": @{@"x": @(frame.origin.x), @"y": @(height - NSMaxY(frame)),
                  @"width": @(frame.size.width), @"height": @(frame.size.height)},
      @"primary": self.fields[index * 2].stringValue,
      @"secondary": self.fields[index * 2 + 1].stringValue,
      @"clicks": self.clicks[index]
    }];
  }
  NSMutableArray *screens = [NSMutableArray new];
  for (NSScreen *screen in NSScreen.screens) {
    NSNumber *display = screen.deviceDescription[@"NSScreenNumber"];
    CGRect bounds = CGDisplayBounds(display.unsignedIntValue);
    [screens addObject:@{@"id": display.stringValue,
      @"x": @(bounds.origin.x), @"y": @(bounds.origin.y),
      @"width": @(bounds.size.width), @"height": @(bounds.size.height),
      @"scale": @(screen.backingScaleFactor)}];
  }
  NSDictionary *snapshot = @{@"pid": @(getpid()), @"bundleId": NSBundle.mainBundle.bundleIdentifier,
    @"windows": windows, @"screens": screens, @"lastCommand": self.lastCommand ?: @"",
    @"active": @(NSApp.active), @"activationPolicy": @(NSApp.activationPolicy),
    @"finishedLaunching": @(NSRunningApplication.currentApplication.finishedLaunching),
    @"keyWindow": NSApp.keyWindow.title ?: @""};
  NSData *data = [NSJSONSerialization dataWithJSONObject:snapshot options:NSJSONWritingPrettyPrinted error:nil];
  [data writeToFile:statePath options:NSDataWritingAtomic error:nil];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.windows = [NSMutableArray new];
  self.fields = [NSMutableArray new];
  self.clicks = [NSMutableArray new];
  for (NSInteger index = 0; index < 2; index++) {
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(80 + index * 660, 200, 600, 360)
      styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
      backing:NSBackingStoreBuffered defer:NO];
    window.title = [NSString stringWithFormat:@"P1 fixture window %ld", (long)index];
    window.delegate = self;
    for (NSInteger fieldIndex = 0; fieldIndex < 2; fieldIndex++) {
      NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(20, 280 - fieldIndex * 80, 550, 40)];
      field.stringValue = [NSString stringWithFormat:@"seed-%ld-%ld", (long)index, (long)fieldIndex];
      field.identifier = [NSString stringWithFormat:@"fixture-field-%ld-%ld", (long)index, (long)fieldIndex];
      field.accessibilityIdentifier = field.identifier;
      if (fieldIndex == 0) [field setAccessibilityLabel:field.identifier];
      field.delegate = self;
      [window.contentView addSubview:field];
      [self.fields addObject:field];
    }
    NSButton *button = [[NSButton alloc] initWithFrame:NSMakeRect(20, 100, 240, 50)];
    button.title = [NSString stringWithFormat:@"Increment %ld", (long)index];
    button.identifier = [NSString stringWithFormat:@"fixture-button-%ld", (long)index];
    button.accessibilityIdentifier = button.identifier;
    button.tag = index;
    button.target = self;
    button.action = @selector(increment:);
    [window.contentView addSubview:button];
    [self.windows addObject:window];
    [self.clicks addObject:@0];
    [window orderFront:nil];
  }
  [self.windows[0] makeKeyAndOrderFront:nil];
  [self.windows[0] makeFirstResponder:self.fields[0]];
  [NSApp activateIgnoringOtherApps:YES];
  [NSTimer scheduledTimerWithTimeInterval:0.025 target:self selector:@selector(readCommand:) userInfo:nil repeats:YES];
  [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:NO block:^(NSTimer *timer) { [self save]; }];
  [self save];
}

- (void)applicationDidBecomeActive:(NSNotification *)notification { [self save]; }
- (void)applicationDidResignActive:(NSNotification *)notification { [self save]; }
- (void)windowDidBecomeKey:(NSNotification *)notification { [self save]; }
- (void)windowDidResignKey:(NSNotification *)notification { [self save]; }

- (void)increment:(NSButton *)sender {
  self.clicks[sender.tag] = @(self.clicks[sender.tag].integerValue + 1);
  if (self.interruptClicks) {
    [self.windows[1] makeKeyAndOrderFront:nil];
    [self.windows[1] makeFirstResponder:self.fields[2]];
  }
  [self save];
}

- (void)controlTextDidChange:(NSNotification *)notification { [self save]; }

- (void)readCommand:(NSTimer *)timer {
  NSData *data = [NSData dataWithContentsOfFile:commandPath];
  if (!data) return;
  NSDictionary *command = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![command isKindOfClass:NSDictionary.class] || [command[@"id"] isEqual:self.lastCommand]) return;
  self.lastCommand = command[@"id"];
  NSUInteger index = [command[@"window"] unsignedIntegerValue];
  if (index >= self.windows.count) return;
  NSWindow *window = self.windows[index];
  NSString *kind = command[@"kind"];
  if ([kind isEqualToString:@"move"]) {
    NSRect frame = window.frame;
    frame.origin.x = [command[@"x"] doubleValue];
    frame.origin.y = CGDisplayBounds(CGMainDisplayID()).size.height - [command[@"y"] doubleValue] - frame.size.height;
    if (command[@"width"]) frame.size.width = [command[@"width"] doubleValue];
    [window setFrame:frame display:YES];
  } else if ([kind isEqualToString:@"focus"]) {
    [window makeKeyAndOrderFront:nil];
    [window makeFirstResponder:self.fields[index * 2 + [command[@"field"] unsignedIntegerValue] % 2]];
    [NSApp activateIgnoringOtherApps:YES];
  } else if ([kind isEqualToString:@"interruptClicks"]) {
    self.interruptClicks = [command[@"enabled"] boolValue];
  } else if ([kind isEqualToString:@"quit"]) {
    [NSApp terminate:nil];
    return;
  }
  [self save];
}
@end

// Keep the foreground recipient tests above independent from the AX-only run.
@interface BackgroundSearchDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate>
@property NSMutableArray<NSWindow *> *windows;
@property NSMutableArray<NSTextField *> *fields;
@property NSMutableArray<NSTextField *> *labels;
@property NSMutableArray<NSMutableDictionary *> *records;
@property NSString *variant;
@property NSInteger delay, activations, keyChanges;
@end

@implementation BackgroundSearchDelegate
- (void)save {
  for (NSUInteger i = 0; i < self.windows.count; i++) {
    NSMutableDictionary *record = self.records[i];
    record[@"title"] = self.windows[i].title;
    record[@"query"] = [self.variant isEqual:@"secure"] ? @"[REDACTED]" : self.fields[i].stringValue;
    record[@"result"] = self.labels[i].stringValue;
  }
  NSDictionary *data = @{@"pid": @(NSProcessInfo.processInfo.processIdentifier),
    @"finishedLaunching": (self.windows.count == 2 ? @YES : @NO), @"activations": @(self.activations),
    @"keyChanges": @(self.keyChanges), @"windows": self.records ?: @[]};
  [[NSJSONSerialization dataWithJSONObject:data options:0 error:NULL]
    writeToFile:statePath options:NSDataWritingAtomic error:NULL];
}
- (void)addWindow:(NSUInteger)i {
  BOOL overlap = [self.variant isEqual:@"overlap"];
  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(70 + (overlap ? 0 : i * 360), 150, 340, 170)
    styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable backing:NSBackingStoreBuffered defer:NO];
  window.title = [self.variant isEqual:@"untitled"] ? @"" : (overlap || !i ? @"Background A" : @"Background B");
  window.releasedWhenClosed = NO;
  window.delegate = self;
  NSTextField *field = [self.variant isEqual:@"secure"] ? [NSSecureTextField new] : [NSSearchField new];
  field.frame = NSMakeRect(16, 110, 300, 28);
  field.editable = ![self.variant isEqual:@"readonly"];
  field.accessibilityIdentifier = @"search-field";
  field.accessibilityLabel = @"Search";
  field.tag = i;
  field.delegate = self;
  NSButton *button = [NSButton buttonWithTitle:@"Search" target:self action:@selector(search:)];
  button.frame = NSMakeRect(16, 67, 110, 34);
  button.tag = i;
  button.accessibilityIdentifier = @"search-button";
  button.enabled = ![self.variant isEqual:@"disabled"];
  NSTextField *label = [NSTextField labelWithString:@"No search yet"];
  label.frame = NSMakeRect(16, 10, 310, 44);
  label.accessibilityIdentifier = @"result-label";
  [window.contentView addSubview:field];
  [window.contentView addSubview:button];
  [window.contentView addSubview:label];
  self.windows[i] = window;
  self.fields[i] = field;
  self.labels[i] = label;
  self.records[i] = [@{@"changes": @0, @"clicks": @0, @"sequence": @0, @"submitted": @""} mutableCopy];
  [window orderFront:nil];
  self.records[i][@"nativeWindowId"] = @(window.windowNumber);
}
- (void)applicationDidFinishLaunching:(NSNotification *)note {
  self.windows = [NSMutableArray new];
  self.fields = [NSMutableArray new];
  self.labels = [NSMutableArray new];
  self.records = [NSMutableArray new];
  [self addWindow:0];
  [self addWindow:1];
  [self save];
  [NSTimer scheduledTimerWithTimeInterval:0.04 repeats:YES block:^(NSTimer *timer) {
    NSData *data = [NSData dataWithContentsOfFile:commandPath];
    if (!data) return;
    NSDictionary *cmd = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    [[NSFileManager defaultManager] removeItemAtPath:commandPath error:NULL];
    [self.windows[1] close];
    if ([cmd[@"command"] isEqual:@"reopen"]) [self addWindow:1];
    [self save];
  }];
}
- (void)controlTextDidChange:(NSNotification *)note {
  NSMutableDictionary *record = self.records[[note.object tag]];
  record[@"changes"] = @([record[@"changes"] integerValue] + 1);
  [self save];
}
- (void)search:(NSButton *)sender {
  NSUInteger i = sender.tag;
  NSMutableDictionary *record = self.records[i];
  record[@"clicks"] = @([record[@"clicks"] integerValue] + 1);
  NSString *query = [self.variant isEqual:@"secure"] ? @"[REDACTED]" : self.fields[i].stringValue;
  record[@"submitted"] = query;
  [self save];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, self.delay * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (self.records[i] != record) return;
    self.labels[i].stringValue = [@"Results for " stringByAppendingString:query];
    record[@"sequence"] = @([record[@"sequence"] integerValue] + 1);
    if ([self.variant isEqual:@"rename"]) self.windows[i].title = @"Renamed";
    [self save];
  });
}
- (void)applicationDidBecomeActive:(NSNotification *)note { self.activations++; [self save]; }
- (void)windowDidBecomeKey:(NSNotification *)note { self.keyChanges++; [self save]; }
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { return NO; }
@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "--session-status") == 0) {
      NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
      NSDictionary *status = @{
        @"locked": @([session[@"CGSSessionScreenIsLocked"] boolValue]),
        @"onConsole": @([session[@"kCGSSessionOnConsoleKey"] boolValue])
      };
      NSData *json = [NSJSONSerialization dataWithJSONObject:status options:0 error:nil];
      puts([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
      return 0;
    }
    BOOL background = argc == 8 && strcmp(argv[3], "--background-search") == 0 &&
      strcmp(argv[4], "--variant") == 0 && strcmp(argv[6], "--delay-ms") == 0;
    if (!background && argc != 3) return 2;
    statePath = [NSString stringWithUTF8String:argv[1]];
    commandPath = [NSString stringWithUTF8String:argv[2]];
    [NSApplication sharedApplication];
    if (background) {
      [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
      BackgroundSearchDelegate *delegate = [BackgroundSearchDelegate new];
      delegate.variant = [NSString stringWithUTF8String:argv[5]];
      delegate.delay = atoi(argv[7]);
      NSApp.delegate = delegate;
      [NSApp run];
      return 0;
    }
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    FixtureDelegate *delegate = [FixtureDelegate new];
    NSApp.delegate = delegate;
    [NSApp run];
  }
  return 0;
}
