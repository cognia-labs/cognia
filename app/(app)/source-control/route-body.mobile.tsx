"use client"

import { SourceControlMobileBody } from "@/components/mobile/source-control/source-control-mobile-body"
import type { RouteBodyProps } from "./route-body"

/** A phone opens none of the tools, so `initialTool` has nobody to go to. */
export default function RouteBody({ initialTool: _, ...props }: RouteBodyProps) {
  return <SourceControlMobileBody {...props} />
}
