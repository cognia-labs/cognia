---
name: hatch-pet
description: Create, redesign, assemble or check a Cognia animated desktop pet from a brief, supplied artwork or drawn frames. Produce an importable v2 sprite pack with motion and pointer tracking. Use for 桌宠创作、重绘和精灵图打包.
license: MIT
metadata:
  cognia.category: creative-design
  cognia.tags: '["pet", "sprite", "animation", "desktop", "桌宠"]'
  default-enabled: true
  delivery: catalog
  triggers:
    surfaces: []
    intents: [create-pet]
  capability-requirements: []
  host-policies: [workspace-confined, permission-ceiling, host-consent, user-language]
---

# Create a Cognia desktop pet

Work in the user's language. Match the requested outcome. For a critique or check, inspect the supplied files and report findings without replacing them. For a new pet, deliver working files. Keep any requested style, accessories and distinctive markings.

## Choose a starting point

- **Brief or drawing.** Design an original full-body character or adapt the user's supplied art. If the request calls for a recognizable character in motion, use their supplied source material. Without it, offer an original character in the requested genre. For an open brief, pick a clear direction and proceed.
- **Redesign.** Identify what must stay recognizable. For a full redesign, redraw the silhouette, proportions, limbs and signature details. For motion-only work preserve the design and replace just the faulty poses.
- **Individual frames or an existing atlas.** Inspect the inputs before drawing. Skip completed work. Preserve the originals and stage corrections separately. An existing 1536×1872 v1 sheet can be imported directly in Cognia. To upgrade it to v2, draw all 16 gazes and set the version explicitly.

Check which drawing, local file and execution tools are available. Work in an authorized output location, outside source files and existing packs. Use a fresh directory for each revision. If limited to text, provide the pose plan and exact missing capability. Never fabricate paths, test results or an installation. Keep private artwork local unless the user has approved sending it to the selected service.

## Draw for motion

Read [the pose and timing guide](references/animation.md) before drawing or mapping frames. It defines the exact rows, anchor points, gaze order and recovery checks.

1. Establish a neutral full-body pose that reads at 96 px on light and dark backgrounds. Fix the foot line, head size, camera, palette and which side carries each accessory. Save this model sheet as the reference for every action.
2. Block out the most different poses first, including the stretched jump and lowest landing. Fit the entire range into a common 192×208 transparent canvas. Reuse the same scale and pivot. Leave space for tips, ears and trailing cloth.
3. Draw contact, passing and recovery poses. For generated artwork, anchor each batch to the approved character and the preceding key pose. For vector drawings, pose jointed parts about their attachment points, sampling the non-uniform frame times from the guide. Let paws bear weight, joints bend, tails follow and cloth settle. For a limbless pet, move the mass, rim, antennae or fins. Avoid whole-image bobbing, cosmetic swaps and repeated stills masquerading as movement.
4. Render the individual frames or complete rows with the available drawing tools. Recheck the pose against the reference after each row. Assemble the grid deterministically so image generation never has to guess the cell boundaries.

## Package and inspect

The bundled [atlas helper](scripts/pet_atlas.py) runs offline with Python 3.9+ and Pillow. Resolve both resources relative to the supplied skill base directory. If Cognia supplies only a catalog, use `load_skill_resource` with the current skill ID and the exact relative path. If execution is allowed, save the helper text unchanged in the working directory. Preserve the host's permission limits. With another available encoder, follow the same layout and perform equivalent checks.

For the helper, put the 73 required transparent frames in one directory as zero-based `r00c00.png` through `r10c07.png`, using only the occupied columns per row. The example assumes the helper is in the current directory. Substitute the real paths and metadata. Choose a new ID when the old version must stay installed.

```sh
python3 pet_atlas.py pack ./frames ./fern --id fern-fox --name Fern --description "A forest fox whose scarf trails behind each leap."
python3 pet_atlas.py check ./fern --preview ./fern-preview.html
```

Use `--format png` on pack if preferred or when WebP encoding is unavailable. To validate an existing v2 pair, run just `check` on its directory. The preview file must also be new.

Open the offline preview in a browser. The controls follow the browser language (English or Chinese). Compare the full and desktop sizes on light and dark backgrounds. Select a thumbnail to pause, use quarter speed to check contact and replay each loop at normal speed. Test pointer tracking in Gaze, including the center. Repair missing poses, cropping, drift, wrong directions or off-model anatomy at the source and recheck. Passing the automated checks alone cannot establish visual quality. State any checks you could not run.

## Hand off to Cognia

Keep **pet.json** and **spritesheet.webp** or **spritesheet.png** in the same directory. Give a short description and the checks actually performed. Link the preview separately. End with the two real absolute paths, each on its own line in backticks, with no other candidate pairs. Report only a verified pair for import.

In a desktop AI Hatch Studio conversation, the user can choose to import and activate the pet after generation. For manual import, open the pet’s Appearance settings, choose the AI sprite skin and select both files together. If the job ran remotely, make both files available for download. A ZIP is optional and must be unpacked before manual import. Importing selects the new pet. Leave that decision to the user.
