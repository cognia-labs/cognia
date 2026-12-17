import { LightweightProviders } from "@/components/providers/lightweight-providers"
import { RuntimeThemeProvider } from "@/components/runtime/lightweight-route-shell"

/** Secondary Tauri windows never import the main application frame. */
export default function WindowLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <RuntimeThemeProvider>
      <LightweightProviders>{children}</LightweightProviders>
    </RuntimeThemeProvider>
  )
}
