// Barrel for the pet subsystem types. Import from `@cognia/plugin-contract/types/pet/index`.

export type {
  PetSpecies,
  PetRarity,
  PetEyes,
  PetHat,
  PetBodyType,
  PetPalette,
  PetBones,
  PetCosmeticOverride,
} from "./bones"
export type { PetVisualState, PetOneShot } from "./visual-state"
export type { PetCharacterBinding } from "./binding"
export type { PetGreetingSlot, PetPushLedger, PetState, PetWatchTopic } from "./state"
export {
  DEFAULT_PET_CARD,
  DEFAULT_PET_PUSH,
  type PetCardSettings,
  type PetPushSettings,
} from "./settings"
export type { PetDelivery, PetDeliverySource, PetStoppedSource } from "./delivery"
export { PET_STATE_ID } from "./state"
export type {
  PetSkin,
  PetSkinId,
  PetSkinSelection,
  PetSkinCapabilities,
  PetRenderMode,
  PetLookTarget,
  PetAssetDiagnostic,
  PetAssetDiagnosticCode,
  PetSkinRenderProps,
  PetFigureActivity,
  PetHitTest,
  PetHitZone,
  PetPlaybackInfo,
  PetFacing,
  PetLocomotion,
} from "./skin"
export type {
  PetMotionPreference,
  PetSettings,
  PetDesktopOverlaySettings,
  PetPositionSpace,
} from "./settings"
export { DEFAULT_PET_SETTINGS, DEFAULT_PET_DESKTOP_OVERLAY } from "./settings"
export type {
  Live2dTransform,
  Live2dMotionOverride,
  Live2dMotionOverrides,
  Live2dParameterRole,
  Live2dParameterMapping,
} from "./live2d"
export { DEFAULT_LIVE2D_TRANSFORM } from "./live2d"
