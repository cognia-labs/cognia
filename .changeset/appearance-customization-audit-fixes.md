---
"cognia-next": patch
---

Fix 29 appearance customization and menu issues across config import/export, auto-mode, plugin themes, wallpapers, lock screen, accessibility, density, and cross-surface theming:

- Export full appearance settings (accent color, style pack, settings icon style, language mode) with scope selection and opt-in sunset coordinates, validate imported configs with field-level errors/diff preview/undo, sanitize malformed persisted rows on boot, guard unsaved panel drafts, and fix VS Code theme re-import/overwrite/deletion handling and strict single-theme validation.
- Keep auto-mode phase local to each device without self-triggering manual snooze, fix cross-midnight timezone-invariant sunrise/sunset calculation, preserve plugin theme selection during cold start, persist and report theme pack partial applies, map plugin theme tokens via canonical CSS variable names, label algorithm-derived built-in variants accurately, and label active theme menu action as deactivate.
- Isolate lock-screen preferences per account with live session freshness and custom gallery wallpaper rendering, cancel stale daily-wallpaper fetches, back up and restore uploaded wallpaper bytes in portable backups, support plugin wallpapers across runtime/legibility/rotation, exclude sidebar from main-content wallpaper and component-translucency scopes, and prevent stale image analysis cache poisoning on wallpaper switches.
- Wire WCAG contrast targets (Off/AA/AAA) and warn vs warn+fix enforcement end-to-end, apply High Contrast and colorblind overlays on top of directly-activated plugin themes, preserve comfortable per-surface density overrides under the Sharp style pack, unify reduce-motion settings across mobile/desktop/CSS/JS, support OKLCH and same-mode live updates in Terminal Auto, and align Canvas, native shells, and boot mirror onto `resolveAppPalette`.
