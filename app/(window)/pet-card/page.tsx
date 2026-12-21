"use client"

import PetCardRouteBody from "./route-body"

// The pet card (ADR-0273 §4, §5): the glass window that shows the pet
// conversation, a view over the main window's runtime. Rendered inside the
// frameless `pet-card` Tauri window, which plan WP5 builds (`open_pet_card`);
// until then nothing opens this route. The desktop shell bypasses this prefix
// (`lib/platform/window-routes.ts`) so no chrome paints, and the boot script
// marks <html> with `data-pet-overlay` for a transparent page.
export default function PetCardPage() {
  return <PetCardRouteBody />
}
