# Cognia mobile spot icons

This folder contains 82 project-matched chibi anime feature illustrations: the
original 16 icons, 65 additions generated on 2026-09-27, and the Harness Evolution
icon added on 2026-10-22. The original assets are preserved. Use these for feature
cards, onboarding, and empty states at 48 px or larger; keep Lucide for compact
16–24 px controls. Main navigation and
the settings sidebar also offer these illustrations at 28 px, with an ordinary
Lucide alternative.

`icon-manifest.json` maps all 60 mobile Me entries, 30 desktop navigation
entries, and 66 desktop settings sections to an appropriate illustration.
Related settings can share the same feature artwork. The 12 mobile home
shortcuts are also mapped in `lib/shell/mobile-home-nav.ts`, with dedicated
Inbox, Templates, Fleet, Servers, and Devices artwork.

All mobile Me entries and home shortcuts use the existing `MobileSpotIcon`
component. Main navigation (the icon rail, expanded rows and More menu) and the
settings sidebar default to anime artwork; Settings → Appearance → Style offers
one Ordinary / Anime switch saved in `AppSettings.settingsIconStyle`.
Chats, New chat, Canvas, Settings, the workspace switcher, More, plugin workspace
entries and team scopes also follow this preference. Config Governance uses the
security illustration; other plugin entries use the plugins illustration.
Built-in teams have distinct feature illustrations, and custom teams use the
teams illustration. Ordinary mode restores the declared plugin glyphs and team
emoji/initials. Explicitly chosen team images, provider logos, and the separate
agent-role avatar set retain their own identity. Compact action controls such as
search, filter, add and disclosure chevrons keep their control glyphs.
Home & Glance also follows the preference: shown/addable module symbols,
plugin module glyphs, active/available shortcut rows, compact shortcuts and the
home shortcut grid all use the same saved style. The mobile workspace chip and
Glance entry point follow it too; resize, reorder, pin and hide controls keep
their action glyphs.

- `style-spec.json` freezes the palette and construction system for later custom batches.
- `icon-manifest.json` records assets and coverage mappings. `grid` and
  `position` describe only the original 4×4 sheet. Each icon's `source` is
  relative to `sourceRoot`, which is resolved from this manifest's directory.
- `generation-prompt.md` stores the original sheet prompt.
- `expansion-prompts.json` stores the shared prompt, individual subjects,
  reference, and built-in generation settings for the additions.
- `../../../assets/icons/cognia-mobile-spots/raw/cognia-chibi-companion.png` is the
  generated 4×4 source sheet.
- `../../../assets/icons/cognia-mobile-spots/raw/expansion/*.png` preserves the
  individual built-in image generation outputs.
- `harness-evolution` adds a dedicated DNA-helix illustration using `png/chat.png`
  as its identity/style reference, with PNG and lossless WebP runtime assets.
- `../../../assets/icons/cognia-mobile-spots/png/*.png` preserves the 512×512 transparent PNG masters outside `public/` (consumed by the sign-in icon generator and QA preview).
- `webp/*.webp` contains the 512×512 transparent WebP runtime assets (`cwebp -q 88 -alpha_q 90 -m 6`) for all 82 icons.
- `../../../assets/icons/cognia-mobile-spots/qa/contact-sheet-magenta.png` is the
  contrasting-background QA sheet. The same directory's `expanded-light.png`,
  `expanded-magenta.png`, and `expanded-dark-48.png` show the original 81 icons.
- [Authoring preview](../../../assets/icons/cognia-mobile-spots/qa/index.html)
  previews the complete inventory on light, dark, and magenta
  backgrounds, with search and adjustable sizes.

Authoring files live outside `public/` so Next.js exports and PWA precaching
only receive runtime assets. Open the preview locally from the checkout; its
relative image paths point to `assets/icons/cognia-mobile-spots/png/`. Preserve those source
PNGs because the sign-in icon generator also consumes them.

For additions, use `png/chat.png` as the shared identity/style reference and
generate one transparent image per feature. Preserve the palette, face,
hair, ear device, halo, pendant, and uniform. Resize without removing alpha;
never overwrite an existing approved asset just to extend the set.

The co-located `mobile-spot-icon.test.tsx` checks asset existence, manifest/name
parity, and complete coverage against the live navigation registries. Extend
those mappings whenever a new built-in entry is added.
