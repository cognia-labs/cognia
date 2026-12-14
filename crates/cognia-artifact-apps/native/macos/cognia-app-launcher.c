/*
 * cognia-app-launcher: the executable inside every Artifact App entry
 * (ADR-0261 §6; plan docs/plans/2026-11-25-artifact-desktop-apps.md, decision
 * D1; evidence docs/evidence/2026-12-13-artifact-app-macos-shim-spike.md,
 * O4, O5, O9, O14, O20–O22).
 *
 * `cognia-desktop-entries` copies this one binary into each
 * `~/Applications/Cognia Apps/<name>.app/Contents/MacOS/` and writes the
 * entry's Info.plist. When the person opens the entry, the launcher:
 *
 *   1. reads `CogniaArtifactAppInstallId` from its own Info.plist and accepts
 *      only a lowercase hyphenated UUID (anything else exits 65);
 *   2. builds `cognia://artifact-app/<installId>` itself, so no other input
 *      can shape the URL;
 *   3. opens that URL with `LSOpenFromURLSpec` in the Cognia host, found by
 *      its bundle id `com.cognia.desktop`: every copy LaunchServices knows
 *      outside the Trash, in the order it lists them, then the scheme's
 *      default handler, but only when that handler is Cognia (another
 *      `cognia:` claimant never receives the URL, evidence O22);
 *   4. exits 0 as soon as one open succeeds. The running host gets the URL
 *      as an Apple Event; a host that is not running is launched with it,
 *      and the URL arrives before `applicationDidFinishLaunching:` (O14).
 *
 * With no Cognia found it shows an alert whose title, message and button come
 * from the Info.plist keys `CogniaHostMissingTitle`, `CogniaHostMissingMessage`
 * and `CogniaHostMissingButton` (the host writes them in the person's
 * language), then exits 69. When copies were found but every open failed, it
 * shows the same alert and exits 70.
 *
 * Deliberately absent: it never execs anything, never reads argv (the
 * signature is `main(void)`), and links only CoreFoundation and CoreServices.
 * `scripts/build/build-entry-launcher.mjs` builds it universal (arm64 and
 * x86_64) with -Wall -Wextra -Wpedantic, and its test checks every property
 * above against this file and the built binary.
 */

#include <CoreFoundation/CoreFoundation.h>
#include <CoreServices/CoreServices.h>

#include <limits.h>
#include <stdio.h>
#include <string.h>

/* sysexits(3) values, spelled out so the header is not needed. */
enum {
  EXIT_LAUNCHED = 0,
  EXIT_BAD_INSTALL_ID = 65, /* EX_DATAERR */
  EXIT_HOST_MISSING = 69,   /* EX_UNAVAILABLE */
  EXIT_OPEN_FAILED = 70     /* EX_SOFTWARE */
};

#define HOST_BUNDLE_ID "com.cognia.desktop"
#define LAUNCH_URL_PREFIX "cognia://artifact-app/"
#define INSTALL_ID_KEY "CogniaArtifactAppInstallId"
#define HOST_MISSING_TITLE_KEY "CogniaHostMissingTitle"
#define HOST_MISSING_MESSAGE_KEY "CogniaHostMissingMessage"
#define HOST_MISSING_BUTTON_KEY "CogniaHostMissingButton"
#define INSTALL_ID_LENGTH 36

/* The shape `EntryId::parse` accepts in cognia-desktop-entries. */
static int is_lowercase_uuid(const char *id, size_t length) {
  size_t index;
  if (length != INSTALL_ID_LENGTH) {
    return 0;
  }
  for (index = 0; index < length; index++) {
    const char c = id[index];
    if (index == 8 || index == 13 || index == 18 || index == 23) {
      if (c != '-') {
        return 0;
      }
    } else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
      return 0;
    }
  }
  return 1;
}

/*
 * The raw Info.plist value, never a localized substitute: the install id is
 * a locator, and an InfoPlist.strings file must not be able to replace it.
 */
static int read_install_id(CFBundleRef bundle, char out[INSTALL_ID_LENGTH + 1]) {
  CFDictionaryRef info = CFBundleGetInfoDictionary(bundle);
  CFTypeRef value;
  if (info == NULL) {
    return 0;
  }
  value = CFDictionaryGetValue(info, CFSTR(INSTALL_ID_KEY));
  if (value == NULL || CFGetTypeID(value) != CFStringGetTypeID()) {
    return 0;
  }
  if (CFStringGetLength((CFStringRef)value) != INSTALL_ID_LENGTH) {
    return 0;
  }
  if (!CFStringGetCString((CFStringRef)value, out, INSTALL_ID_LENGTH + 1,
                          kCFStringEncodingASCII)) {
    return 0;
  }
  return is_lowercase_uuid(out, strlen(out));
}

/* A copy inside a Trash folder is never a host to open. */
static int is_in_trash(CFURLRef app) {
  char path[PATH_MAX];
  const char *segment;
  if (!CFURLGetFileSystemRepresentation(app, true, (UInt8 *)path, sizeof path)) {
    /* A path that cannot be read cannot be judged; skip it. */
    return 1;
  }
  segment = path;
  while (*segment != '\0') {
    const char *end = strchr(segment, '/');
    const size_t length = end ? (size_t)(end - segment) : strlen(segment);
    if ((length == 6 && strncmp(segment, ".Trash", 6) == 0) ||
        (length == 8 && strncmp(segment, ".Trashes", 8) == 0)) {
      return 1;
    }
    if (end == NULL) {
      break;
    }
    segment = end + 1;
  }
  return 0;
}

/* Whether the bundle at `app` declares the Cognia host's bundle id. */
static int is_cognia(CFURLRef app) {
  CFBundleRef bundle = CFBundleCreate(kCFAllocatorDefault, app);
  CFStringRef identifier;
  int matches = 0;
  if (bundle == NULL) {
    return 0;
  }
  identifier = CFBundleGetIdentifier(bundle);
  if (identifier != NULL) {
    matches = CFStringCompare(identifier, CFSTR(HOST_BUNDLE_ID), 0) == kCFCompareEqualTo;
  }
  CFRelease(bundle);
  return matches;
}

static int already_tried(CFArrayRef tried, CFURLRef app) {
  CFIndex index;
  if (tried == NULL) {
    return 0;
  }
  for (index = 0; index < CFArrayGetCount(tried); index++) {
    if (CFEqual(CFArrayGetValueAtIndex(tried, index), app)) {
      return 1;
    }
  }
  return 0;
}

/* Open `url` in exactly the application at `app`. */
static OSStatus open_in(CFURLRef app, CFURLRef url) {
  const void *items[1];
  CFArrayRef item_urls;
  LSLaunchURLSpec spec;
  OSStatus status;
  items[0] = url;
  item_urls = CFArrayCreate(kCFAllocatorDefault, items, 1, &kCFTypeArrayCallBacks);
  if (item_urls == NULL) {
    return memFullErr;
  }
  memset(&spec, 0, sizeof spec);
  spec.appURL = app;
  spec.itemURLs = item_urls;
  spec.launchFlags = kLSLaunchDefaults;
  status = LSOpenFromURLSpec(&spec, NULL);
  CFRelease(item_urls);
  return status;
}

/* A localized Info.plist string, or `fallback` when the key is absent. */
static CFStringRef info_string(CFBundleRef bundle, CFStringRef key, CFStringRef fallback) {
  CFTypeRef value = bundle ? CFBundleGetValueForInfoDictionaryKey(bundle, key) : NULL;
  if (value != NULL && CFGetTypeID(value) == CFStringGetTypeID() &&
      CFStringGetLength((CFStringRef)value) > 0) {
    return (CFStringRef)value;
  }
  return fallback;
}

static void show_host_missing_alert(CFBundleRef bundle) {
  CFOptionFlags response = 0;
  /* The host always writes all three keys; the fallbacks only cover a
   * hand-made bundle. */
  CFStringRef title =
      info_string(bundle, CFSTR(HOST_MISSING_TITLE_KEY), CFSTR("Cognia is not available"));
  CFStringRef message = info_string(bundle, CFSTR(HOST_MISSING_MESSAGE_KEY),
                                    CFSTR("Install Cognia, then open this app again."));
  CFStringRef button = info_string(bundle, CFSTR(HOST_MISSING_BUTTON_KEY), CFSTR("OK"));
  (void)CFUserNotificationDisplayAlert(0, kCFUserNotificationStopAlertLevel, NULL, NULL, NULL,
                                       title, message, button, NULL, NULL, &response);
}

int main(void) {
  CFBundleRef bundle = CFBundleGetMainBundle();
  char install_id[INSTALL_ID_LENGTH + 1];
  char url_text[sizeof LAUNCH_URL_PREFIX + INSTALL_ID_LENGTH];
  CFURLRef url;
  CFArrayRef hosts;
  CFURLRef handler;
  CFIndex index;
  int found = 0;
  int opened = 0;

  if (bundle == NULL || !read_install_id(bundle, install_id)) {
    fputs("cognia-app-launcher: " INSTALL_ID_KEY " is missing or not a lowercase UUID\n",
          stderr);
    return EXIT_BAD_INSTALL_ID;
  }
  if (snprintf(url_text, sizeof url_text, "%s%s", LAUNCH_URL_PREFIX, install_id) !=
      (int)(sizeof url_text - 1)) {
    return EXIT_OPEN_FAILED;
  }
  url = CFURLCreateWithBytes(kCFAllocatorDefault, (const UInt8 *)url_text,
                             (CFIndex)strlen(url_text), kCFStringEncodingASCII, NULL);
  if (url == NULL) {
    return EXIT_OPEN_FAILED;
  }

  hosts = LSCopyApplicationURLsForBundleIdentifier(CFSTR(HOST_BUNDLE_ID), NULL);
  if (hosts != NULL) {
    for (index = 0; index < CFArrayGetCount(hosts) && !opened; index++) {
      CFURLRef host = (CFURLRef)CFArrayGetValueAtIndex(hosts, index);
      if (is_in_trash(host)) {
        continue;
      }
      found = 1;
      opened = open_in(host, url) == noErr;
    }
  }

  if (!opened) {
    handler = LSCopyDefaultApplicationURLForURL(url, kLSRolesAll, NULL);
    if (handler != NULL) {
      if (!already_tried(hosts, handler) && !is_in_trash(handler) && is_cognia(handler)) {
        found = 1;
        opened = open_in(handler, url) == noErr;
      }
      CFRelease(handler);
    }
  }

  if (hosts != NULL) {
    CFRelease(hosts);
  }
  CFRelease(url);

  if (opened) {
    return EXIT_LAUNCHED;
  }
  show_host_missing_alert(bundle);
  return found ? EXIT_OPEN_FAILED : EXIT_HOST_MISSING;
}
