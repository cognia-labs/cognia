import { AppFrame } from "./app-frame"

/** Every application route: the runtime and the platform chrome around it. */
export default function AppLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <AppFrame>{children}</AppFrame>
}
