/** A room whose id matches its fields, for suites that never dial a relay. */

import { deriveRoomId, type RoomDescriptor } from "../crypto"

export function testRoom(fields: Partial<Omit<RoomDescriptor, "roomId">> = {}): RoomDescriptor {
  const room = {
    roomNonce: "nonce",
    desktopSigningKey: "desktop-key",
    mobileSigningKey: "mobile-key",
    notAfter: Number.MAX_SAFE_INTEGER,
    ...fields,
  }
  return { ...room, roomId: deriveRoomId(room) }
}
