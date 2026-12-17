# Cognia v2 sprite layout

Use a single static transparent image, **1536×2288 px**, with eight columns and eleven rows. Coordinates are zero-based, starting at the top left. Each 192×208 cell starts at `(192 × column, 208 × row)`. Keep the 15 unused cells transparent. Place no guides, row labels, background, text or cast floor shadow on the sheet.

## Pose plan

The normal player uses the following delays in milliseconds. A longer final frame supplies the hold. Repeating the first pose at the end can make a loop stall.

| Row | Occupied columns | Timing | Pose progression |
| --- | --- | --- | --- |
| 0 · idle | 0–5 | 280, 110, 110, 140, 140, 320 | Clear neutral pose, inhale, delayed ear or fin twitch, blink, exhale, settle. Start with open eyes. |
| 1 · travel right | 0–7 | 120 × 7, 220 | Right-facing contact, down, pass, lift, opposite contact, down, pass, rise toward the next contact. |
| 2 · travel left | 0–7 | 120 × 7, 220 | Reverse travel. Restore any asymmetric patch, badge or light after mirroring. |
| 3 · wave | 0–3 | 140 × 3, 280 | Raise a paw, sweep out, flick back, relax into a friendly hold. Tilt the head away so the gesture stays visible. |
| 4 · jump | 0–4 | 140 × 4, 280 | Compress, push off, float at the apex, absorb the landing, recover. Used for celebrations and falls too. |
| 5 · setback | 0–7 | 140 × 7, 240 | Startle, draw in, slump, let appendages catch up, breathe and recover. This row also serves sad and unwell reactions. |
| 6 · waiting | 0–5 | 150 × 5, 260 | Notice something, lean, tap a foot or curl a tendril, pause expectantly. |
| 7 · working | 0–5 | 120 × 5, 220 | Concentrate on a small task, alternating two precise working gestures and a look up. This is also the thinking row. |
| 8 · review | 0–5 | 150 × 5, 280 | Scan, focus, nod, settle with a clear result. Keep temporary props attached to the hand. |
| 9 · gaze | 0–7 | fixed by pointer | Up, up-right in three steps, right, down-right in three steps. |
| 10 · gaze | 0–7 | fixed by pointer | Down, down-left in three steps, left, up-left in three steps. |

There are **57 action frames and 16 gaze poses**. At rest, a centered pointer returns to idle. Hold the neutral torso and move the pupils, lids, snout or antennae together. Gaze index `i` points along `(sin(iπ/8), −cos(iπ/8))` in screen coordinates. Check up at r09c00, right at r09c04, down at r10c00 and left at r10c04. Adjacent directions should be distinguishable without a jump at the wrap. Ordinary packs use row 0 for sleeping. Do not repurpose a gaze row for sleep.

## Drawing and repair

- Use one coordinate system. A standing character might plant both feet near y=188 with the center of mass near x=96. Pick the baseline to fit the tallest silhouette and highest jump. Keep the camera fixed, including while running in place.
- Stagger the response. For a hare, compress the hind legs before they extend and let the ears trail on takeoff. For a jellyfish, contract the bell as tendrils extend and let the tips catch up. For a robot, articulate the shoulder and elbow in sequence with a brief mechanical settle.
- Compare the first, middle and final frames side by side. Look for changes in head size, detached limbs, light direction and costume. Check frame zero as a standalone reduced-motion pose. Pause at contact and check weight transfer and foot alignment.
- On white and dark backgrounds inspect halos, checkerboard pixels, stray debris and edge warnings. Correct the source framing of the entire sequence when necessary. Scaling each bounding box to fit independently causes visible pumping.
- The helper rejects unreadable or empty cells, missing transparent backgrounds, static motion rows and duplicate gazes. Treat edge contact and a completely unchanged silhouette across a non-idle action as review warnings. If only the face moves, return to the contact poses and redraw the weight shift. Verify each distinct drawing visually, including how it leads into the next one.

## Import contract

```json
{
  "id": "fern-fox",
  "displayName": "Fern",
  "description": "A forest fox whose scarf trails behind each leap.",
  "spriteVersionNumber": 2,
  "spritesheetPath": "spritesheet.webp"
}
```

Use a unique lowercase slug matching `^[a-z0-9]+(?:[-_][a-z0-9]+)*$` up to 64 characters. Keep the display name and description nonblank, within 100 and 500 UTF-16 code units respectively. Use UTF-8 JSON under 64 KiB for chat import. Keep the actual image at or below 25 MiB and match its format to the exact basename in the manifest. For PNG use `spritesheet.png`. A missing version means v1. A bare image also follows the v1 import path, so always hand over both files for v2.
