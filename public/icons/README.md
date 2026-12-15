# Cognia app artwork

The full-bleed portrait in `src-tauri/icons/icon.png` is the 1024×1024
master. Keep the headset and blue halo within the frame. At 48 px and
below, crop more closely around the eyes and headset before downsizing.

- `public/manifest.webmanifest` references `icon-192.png` and `icon-512.png` with rounded
  transparent corners. `icon-512-maskable.png` centers a circular 400 px
  portrait on an opaque 512 px midnight canvas.
- `app/` and `docs/app/` use matching 180 px Apple icons and multi-size
  favicons. The desktop ICO and ICNS include their own smaller renditions.
  The monochrome macOS tray follows the orbital C in `lib/tray/icon-builder.ts`.
- iOS uses the opaque master and centers `mobile/resources/splash.png` on
  the launch canvas. See `mobile/scripts/configure-ios-project.mjs`.
- Android uses separate legacy, round and adaptive foreground icons. Match
  the launch background to `#01061E`. Keep the named paths in
  `drawable/cognia_launch_art.xml` in sync with the Android 12 animation.

For character illustrations, use the transparent masters in
`assets/icons/` and the matching WebP files under this directory.
