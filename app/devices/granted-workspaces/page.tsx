"use client"

import { GrantedWorkspacesPage } from "@/components/devices/granted-workspaces/granted-workspaces-page"

/**
 * `/devices/granted-workspaces` (ADR-0245): the workspaces a restricted paired
 * device may open on its Host. Under `/devices` so it shares that route's
 * capability and surface, which a restricted device can reach.
 */
export default function GrantedWorkspacesRoute() {
  return <GrantedWorkspacesPage />
}
