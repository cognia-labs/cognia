import { PublicFrame } from "./public-frame"

/**
 * Public documents: the share viewer, the status page and the two OAuth
 * returns. They load without the application runtime; see `PublicFrame`.
 */
export default function PublicLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <PublicFrame>{children}</PublicFrame>
}
