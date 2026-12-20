import {
  computeSnowdriftScale,
  createAmbientSim,
  renderAmbientFrame,
  resizeAmbientSim,
  stepAmbientSim,
  targetParticleCount,
  type AmbientSimConfig,
} from "./ambient-particle-sim"

function seededRng(seed = 42): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

describe("ambient-particle-sim", () => {
  it("clamps target particle count safely within bounds", () => {
    expect(
      targetParticleCount({ mode: "viewport-ambient", preset: "snowfall", intensity: 0.01 })
    ).toBe(10)
    expect(
      targetParticleCount({ mode: "viewport-ambient", preset: "snowfall", intensity: 10 })
    ).toBe(100)
    expect(targetParticleCount({ mode: "composer-local", preset: "snow", intensity: 1 })).toBe(56)
  })

  it("lands composer-local flakes on roofY while allowing outer flanks to drift deeper", () => {
    const sim = createAmbientSim(400, 136, seededRng(7))
    const config: AmbientSimConfig = {
      mode: "composer-local",
      preset: "snow",
      intensity: 1,
      flankPx: 22,
      roofOffsetFromBottomPx: 20, // roofY = 116
    }

    // Seed two controlled particles: one in the center past roofY, one on the left flank past roofY
    sim.particles = [
      {
        x: 200,
        y: 120,
        vx: 0,
        vy: 10,
        size: 2,
        swayAmp: 0,
        swayFreq: 1,
        phase: 0,
        rotation: 0,
        spin: 0,
        alpha: 0.8,
        shape: "dot",
        seed: 0.5,
      },
      {
        x: 8,
        y: 120,
        vx: 0,
        vy: 10,
        size: 2,
        swayAmp: 0,
        swayFreq: 1,
        phase: 0,
        rotation: 0,
        spin: 0,
        alpha: 0.8,
        shape: "dot",
        seed: 0.5,
      },
    ]

    // Keep exact count by temporarily passing low intensity? Instead step directly after matching count
    const visible = stepAmbientSim(sim, { ...config, intensity: 0.2 }, 0.016, 1)
    // Center particle (> roofY 116) respawned above top; left flank particle (x=8 < 22) stays visible at y ~120.16
    expect(sim.particles[0]!.y).toBeLessThan(0)
    expect(visible.some((p) => p.x < 22 && p.y > 116)).toBe(true)
  })

  it("attenuates viewport-ambient opacity near the center reading column", () => {
    const sim = createAmbientSim(1000, 800, seededRng(11))
    resizeAmbientSim(sim, 1000, 800)
    const config: AmbientSimConfig = {
      mode: "viewport-ambient",
      preset: "snowfall",
      intensity: 0.2,
      centerColumnCalm: 1,
    }
    sim.particles = [
      {
        x: 500, // dead center
        y: 200,
        vx: 0,
        vy: 10,
        size: 3,
        swayAmp: 0,
        swayFreq: 1,
        phase: 0,
        rotation: 0,
        spin: 0,
        alpha: 0.5,
        shape: "flake",
        seed: 0.2,
      },
      {
        x: 40, // far edge
        y: 200,
        vx: 0,
        vy: 10,
        size: 3,
        swayAmp: 0,
        swayFreq: 1,
        phase: 0,
        rotation: 0,
        spin: 0,
        alpha: 0.5,
        shape: "flake",
        seed: 0.2,
      },
    ]
    const visible = stepAmbientSim(sim, config, 0.016, 0)
    const center = visible.find((p) => Math.abs(p.x - 500) < 1)
    const edge = visible.find((p) => Math.abs(p.x - 40) < 1)
    expect(center).toBeDefined()
    expect(edge).toBeDefined()
    expect(center!.alpha).toBeLessThan(edge!.alpha)
  })

  it("draws frames through the shared effect-renderer without throwing", () => {
    const sim = createAmbientSim(300, 120, seededRng(3))
    const ctx = {
      clearRect: jest.fn(),
      save: jest.fn(),
      restore: jest.fn(),
      translate: jest.fn(),
      rotate: jest.fn(),
      beginPath: jest.fn(),
      closePath: jest.fn(),
      moveTo: jest.fn(),
      lineTo: jest.fn(),
      bezierCurveTo: jest.fn(),
      arc: jest.fn(),
      fill: jest.fn(),
      stroke: jest.fn(),
    } as unknown as CanvasRenderingContext2D

    renderAmbientFrame(
      ctx,
      sim,
      { mode: "composer-local", preset: "snow", intensity: 0.5 },
      "#e6f5ff",
      0.016,
      1
    )
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 300, 120)
    expect(ctx.save).toHaveBeenCalled()
  })

  it("computes snowdrift scale cleanly from context usage fraction", () => {
    expect(computeSnowdriftScale(0.5, false)).toBe(1)
    expect(computeSnowdriftScale(null, true)).toBe(1)
    expect(computeSnowdriftScale(0, true)).toBe(0.65)
    expect(computeSnowdriftScale(1, true)).toBe(1.45)
    expect(computeSnowdriftScale(0.5, true)).toBe(1.05)
  })
})
