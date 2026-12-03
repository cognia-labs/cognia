"use client"

import dynamic from "next/dynamic"
import { RouteBodyLoading } from "./route-body-loading"

const AppShellMobile = dynamic(
  () => import("@/components/app-shell-mobile").then((module) => module.AppShellMobile),
  { ssr: false, loading: () => <RouteBodyLoading /> }
)

export default function RouteBody() {
  return <AppShellMobile />
}
