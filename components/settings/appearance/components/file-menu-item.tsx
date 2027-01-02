"use client"

/**
 * A menu row that opens the file picker.
 *
 * A label around the input, not a row that `.click()`s a hidden one: the tap
 * lands on the file input itself, which is what opens reliably inside the
 * mobile WebView. The menu has to stay open until a file arrives, because
 * closing it unmounts the input and loses the pick; the caller closes it from
 * `onFile`.
 */
import type { ReactNode } from "react"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { usePlatform } from "@/hooks/use-platform"

export interface FileMenuItemProps {
  /**
   * The picker's filter, left off on a phone: the Android WebView turns it into
   * the intent's MIME filter, and some builds then offer no picker at all. The
   * caller validates what it reads either way.
   */
  accept: string
  onFile: (file: File) => void
  testId?: string
  children: ReactNode
}

export function FileMenuItem({ accept, onFile, testId, children }: FileMenuItemProps) {
  const phone = usePlatform() === "mobile"
  return (
    <DropdownMenuItem asChild onSelect={(event) => event.preventDefault()}>
      <label>
        {children}
        <Input
          type="file"
          accept={phone ? undefined : accept}
          className="sr-only"
          data-testid={testId}
          onChange={(event) => {
            const file = event.target.files?.[0]
            // Reset so picking the same file again fires `change` again.
            event.target.value = ""
            if (file) onFile(file)
          }}
        />
      </label>
    </DropdownMenuItem>
  )
}
