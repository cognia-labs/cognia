// Secondary motion in the SVG drawing's own coordinate system. The body
// supplies travel and timing. Each track is local to an illustrated pivot.
import type {
  PetLocomotion,
  PetOneShot,
  PetSpecies,
  PetVisualState,
} from "@cognia/plugin-contract/types/pet/index"

export type JointName =
  | "rotor"
  | "balance"
  | "head"
  | "tail"
  | "crest"
  | "trinket"
  | "fringe"
  | `${"ear" | "arm" | "wing" | "foot"}${"L" | "R"}`

export type PetPose =
  PetVisualState | PetOneShot | Exclude<PetLocomotion["mode"], "resting"> | "held"

function frame(angle = 0, x = 0, y = 0, sx = 1, sy = 1) {
  return { angle, x, y, sx, sy }
}
type Tracks = Partial<Record<JointName, ReturnType<typeof frame>[]>>
const rest = frame()
// A propeller viewed edge-on alternates the blade colors around the pin.
export const rotor = [rest, frame(0, 0, 0, -1), rest]
function turn(...angles: number[]) {
  return [rest, ...angles.map((v) => frame(v)), rest]
}

// Give the eye one small detail to follow at rest. A hold between twitches
// keeps the entire drawing from oscillating in unison.
const IDLE: Record<PetSpecies, Tracks> = {
  duck: { wingL: turn(3, 8, 1), wingR: turn(-3, -8, -1), crest: turn(0, -14, 4) },
  cat: { earL: turn(0, 0, 0, -14, 6, 0, 0), tail: turn(-10, 3, 9), trinket: turn(0, 8, -4) },
  rabbit: { earL: turn(-10, -4, 3), earR: turn(0, 9, -4), crest: turn(3, -8, 2) },
  owl: { head: turn(0, 9, 9, 4, -5, -5), earR: turn(0, 0, -8, 2) },
  penguin: { head: turn(-4, -4, 3), fringe: turn(-5, 9, 4), wingR: turn(0, -13, -6) },
  turtle: { head: [rest, frame(-3, -1, 2), frame(2, 1, -1), rest], crest: turn(0, 14, 4) },
  fox: { tail: turn(5, -13, -8), earR: turn(0, 0, 9, -5, 0), fringe: turn(0, 8, -4) },
  dragon: { wingL: turn(8, -6, 3), wingR: turn(-8, 6, -3), tail: turn(0, -10, 6) },
  axolotl: { earL: turn(-7, 6, -4), earR: turn(5, -7, 3), tail: turn(6, -11, 2) },
  blob: {
    head: [rest, frame(0, 0, 0, 1.025, 0.95), rest],
    fringe: [rest, frame(0, 2, -4), rest],
    crest: turn(12, -10),
  },
  cactus: { head: turn(3, -3), armL: turn(0, 8, 0), crest: turn(-10, 7, -4) },
  mushroom: { head: turn(-5, -2, 4), fringe: turn(4, -6, 2), trinket: turn(0, 10, -5) },
  capybara: { head: [rest, frame(2, 0, 2), rest], crest: turn(0, -9, 7, -2) },
  robot: { head: turn(0, -5, -5, 0), crest: turn(0, 0, 17, -8, 4, 0) },
  ghost: {
    tail: turn(11, -8, 5),
    armL: turn(8, 18, 4),
    armR: turn(-5, -11, -8),
    trinket: turn(5, -8),
  },
  octopus: {
    armL: turn(15, -7),
    armR: turn(-7, -18, 6),
    fringe: turn(-9, 6),
    trinket: turn(8, -10),
  },
  snail: { earL: turn(-14, 7, 3), earR: turn(0, 12, -9), trinket: turn(9, -5, 4) },
  chonk: { armL: turn(-10, 3, -8, 2), armR: turn(10, -3, 8, -2), trinket: turn(-6, 5, -3) },
}

function stride(species: PetSpecies, climbing: boolean): Tracks {
  // One left-right pair spans two body bobs. Hold the supporting paw
  // against the ground during the other paw's forward arc.
  const stride = species === "penguin" || species === "turtle" ? 2.2 : 4
  const lift = climbing ? -6 : -3.5
  const reach = climbing ? 46 : 18
  const tracks: Tracks = {
    footL: [rest, frame(-12, stride, lift), rest, frame(6, -stride, 1.8), rest],
    footR: [rest, frame(6, -stride, 1.8), rest, frame(-12, stride, lift), rest],
    armL: turn(reach, 0, -reach),
    armR: turn(-reach, 0, reach),
    wingL: turn(7, 22, 6),
    wingR: turn(-7, -22, -6),
    head: turn(-3, 0, 3),
    tail: turn(-12, 2, 8),
    fringe: turn(10, -5, 9),
    trinket: turn(-13, 0, 13),
    earL: turn(-6, 5, -3),
    earR: turn(3, -5, 6),
    crest: turn(9, -8, 5),
  }
  switch (species) {
    case "duck":
    case "penguin":
      // Counter the second bob so the body rocks over the opposite foot.
      tracks.balance = turn(0, 0, -8)
      break
    case "rabbit":
      tracks.footL = [rest, frame(-10, 1, -3), rest, frame(-10, 1, -3), rest]
      tracks.footR = tracks.footL
      tracks.earL = turn(-14, 6, -14, 6)
      tracks.earR = turn(12, -8, 12, -8)
      break
    case "snail":
    case "blob":
      tracks.head = [rest, frame(3, 2, 1, 1.06, 0.94), frame(-1, 0, -1, 0.96, 1.05), rest]
      tracks.fringe = turn(-4, 3)
      break
    case "ghost":
    case "octopus":
      tracks.tail = turn(14, -12)
      tracks.armR = turn(5, -24, 8)
      tracks.wingL = turn(19, -7, 6)
      break
    case "cactus":
      tracks.armL = turn(-7, 8)
      tracks.armR = turn(-8, 7)
      break
  }
  return tracks
}

export function jointTracks(species: PetSpecies, pose: PetPose): Tracks {
  const raised = species === "cactus" || species === "octopus"
  const wave = raised
    ? turn(15, -12, 14, -10)
    : species === "chonk"
      ? turn(-85, -132, -92, -125, -68)
      : turn(-58, -91, -50, -84, -42)
  switch (pose) {
    case "idle":
      return IDLE[species]
    case "walking":
    case "climbing":
      return stride(species, pose === "climbing")
    case "greeting":
    case "wave":
      return {
        head: turn(-5, -8, -6, -7),
        armR: wave,
        wingR: species === "dragon" ? turn(-20, 5, -23, 2) : wave,
        earR: turn(10, -8, 9, -4),
        tail: turn(-15, 5, -12),
        crest: turn(11, -16, 12, -9),
        fringe: turn(-8, 10, -5),
      }
    case "thinking":
      return {
        head: turn(-4, -8, -8, -2),
        armL: turn(-10, -24, -18),
        earR: turn(8, -3),
        crest: turn(-9, 6),
      }
    case "review":
      return {
        head: turn(-6, 7, 3),
        earL: turn(-8, 3),
        earR: turn(4, -6),
        armR: turn(-21, -8),
        fringe: turn(7, -5),
      }
    case "waiting":
      return {
        footR: [rest, frame(-7, 0, -3), rest],
        head: turn(4, 2),
        tail: turn(-9, 4),
        crest: turn(7, -10),
      }
    case "sleepy":
    case "sleeping":
      return {
        head: [rest, frame(5, 0, 2, 1.02, 0.94), frame(5, 0, 2, 1.01, 0.97), rest],
        earL: turn(-12, -7),
        earR: turn(12, 7),
        tail: turn(4, -6),
        crest: turn(7, 12),
      }
    case "held":
    case "falling": {
      const angle = pose === "falling" ? 44 : 15
      return {
        head: turn(-3, 4),
        armL: turn(angle, -6),
        armR: turn(-angle, 6),
        wingL: turn(angle, 4),
        wingR: turn(-angle, -4),
        footL: turn(-18, 9),
        footR: turn(17, -10),
        tail: turn(-13, 8),
        crest: turn(13, -12),
      }
    }
    case "fed":
    case "interacting":
      return {
        head: [rest, frame(3, 0, 3, 1, 0.95), rest, frame(-3, 0, 2), rest],
        armL: turn(-23, -12, -22),
        armR: turn(23, 12, 22),
        trinket: turn(10, -9, 5),
        crest: turn(-14, 8, -6),
      }
    case "petted":
    case "love":
      return {
        head: turn(-7, 6, -3),
        earL: turn(-18, 7),
        earR: turn(18, -7),
        armL: turn(-18, 3),
        armR: turn(18, -3),
        tail: turn(-10, 8, -6),
        crest: turn(-8, 15, -4),
      }
    case "unwell":
    case "sad":
      return {
        head: [rest, frame(6, 0, 2), rest],
        earL: turn(-13),
        earR: turn(13),
        wingL: turn(-9),
        wingR: turn(9),
        crest: turn(10),
      }
    case "error":
    case "surprised":
      return {
        head: [rest, frame(0, 0, -2, 0.96, 1.06), rest],
        earL: turn(9, -5),
        earR: turn(-9, 5),
        crest: turn(-12, 9),
        tail: turn(-13, 7),
      }
    case "land":
    case "hatch":
      return {
        head: [
          rest,
          frame(0, 0, 3, 1.09, 0.82),
          frame(0, 0, -1, 0.96, 1.09),
          frame(0, 0, 1, 1.02, 0.97),
          rest,
        ],
        earL: turn(-19, 9, -3),
        earR: turn(19, -9, 3),
        crest: turn(12, -10, 5),
        tail: turn(8, -9, 2),
        fringe: turn(-12, 9, -3),
      }
    case "happy":
    case "levelUp":
    case "evolving":
      return {
        head: [rest, frame(-4, 0, 1, 1.04, 0.94), frame(3, 0, -1, 0.98, 1.04), rest],
        armL: turn(raised ? 12 : 42, 4),
        armR: turn(raised ? -12 : -42, -4),
        wingL: turn(34, -7),
        wingR: turn(-34, 7),
        footL: turn(17, -7),
        footR: turn(-17, 7),
        earL: turn(-9, 7),
        earR: turn(9, -7),
        trinket: turn(-14, 10),
        crest: turn(14, -7),
        fringe: turn(11, -9),
      }
  }
}
