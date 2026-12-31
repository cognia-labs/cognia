export type VoiceTaskRefusal =
  | "private"
  | "empty"
  | "chat-gone"
  | "other-computer"
  | "needs-app"
  | "ssh-folder"
  | "team-chat"
  | "other-folder"
  | "folder-gone"
  | "folder-unreadable"
  | "branch-waiting"
  | "no-desktop"
  | "agent-without-desktop"
  | "agent-needs-model"
  | "other-desktop"
  | "no-window"
  | "desktop-busy"

/**
 * Why nothing was started: `reason` for the screen, the message in words the
 * voice model can pass on.
 */
export class VoiceTaskRefusedError extends Error {
  constructor(
    readonly reason: VoiceTaskRefusal,
    message: string
  ) {
    super(message)
    this.name = "VoiceTaskRefusedError"
  }
}
