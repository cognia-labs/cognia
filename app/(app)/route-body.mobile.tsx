"use client"

import { loadedComponent } from "@/components/shared/loaded-component"
import { RouteBodyLoading } from "./route-body-loading"

const AppShellMobile = loadedComponent(
  typeof window !== "undefined" &&
    (() => import("@/components/app-shell-mobile").then((module) => module.AppShellMobile)),
  RouteBodyLoading
)

export default function RouteBody() {
  return <AppShellMobile />
}
