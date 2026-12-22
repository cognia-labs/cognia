/**
 * The plugin contract's share of `lib/signaling/crypto.ts`, which re-exports these.
 */
export interface RoomDescriptor {
  roomId: string
  roomNonce: string
  desktopSigningKey: string
  mobileSigningKey: string
  notAfter: number
}
