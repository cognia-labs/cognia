/**
 * @jest-environment node
 */
import { preprocessMentions, type MentionPreprocessDeps } from "./preprocess"

function makeDeps(over: Partial<MentionPreprocessDeps> = {}): MentionPreprocessDeps & {
  enabled: string[]
  notices: string[]
  dispatched: Array<{ id: string; prompt: string }>
} {
  const enabled: string[] = []
  const notices: string[] = []
  const dispatched: Array<{ id: string; prompt: string }> = []
  return {
    enabled,
    notices,
    dispatched,
    setSkillEnabled: (id) => {
      enabled.push(id)
    },
    dispatchAgent: async (id, prompt) => {
      dispatched.push({ id, prompt })
      return { text: `result of ${id}`, ok: true }
    },
    notice: (m) => {
      notices.push(m)
    },
    skillIdsByToken: async () =>
      new Map([
        ["skill_cite", "skill_cite"],
        ["skill_concise", "skill_concise"],
        // A friendly slug resolves to the same row id the popup would persist.
        ["cite", "skill_cite"],
      ]),
    knownAgentIds: async () => new Set(["code-reviewer", "researcher"]),
    locale: undefined,
    ...over,
  }
}

describe("preprocessMentions", () => {
  it("returns the text unchanged when there are no mentions", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("just a normal prompt", deps)
    expect(out.prompt).toBe("just a normal prompt")
    expect(out.enabledSkills).toEqual([])
    expect(deps.enabled).toEqual([])
  })

  it("enables a known skill and strips its token", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("explain @skill:skill_cite this", deps)
    expect(deps.enabled).toEqual(["skill_cite"])
    expect(out.enabledSkills).toEqual(["skill_cite"])
    expect(out.prompt).toBe("explain this")
  })

  it("dedupes repeated skill tokens but still strips all of them", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("@skill:skill_cite a @skill:skill_cite b", deps)
    expect(deps.enabled).toEqual(["skill_cite"])
    expect(out.prompt).toBe("a b")
  })

  it("localizes the unknown-mention notices (G05)", async () => {
    const deps = makeDeps({ locale: "zh-CN" })
    await preprocessMentions("@skill:bogus @agent:ghost hi", deps)
    expect(deps.notices).toEqual([
      "未知技能“bogus”，已忽略。可用 /skill 查看可用技能。",
      "未知子代理“ghost”，已忽略。可用 /agents 查看可用子代理。",
    ])
  })

  it("warns on an unknown skill and leaves nothing enabled", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("@skill:bogus hi", deps)
    expect(deps.enabled).toEqual([])
    expect(out.enabledSkills).toEqual([])
    expect(deps.notices[0]).toMatch(/Unknown skill "bogus"/)
    expect(out.prompt).toBe("hi")
  })

  it("dispatches a known agent and substitutes a result block", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("@agent:researcher find the bug", deps)
    expect(deps.dispatched).toEqual([{ id: "researcher", prompt: "find the bug" }])
    expect(out.prompt).toContain('<agent id="researcher">')
    expect(out.prompt).toContain("result of researcher")
    expect(out.prompt).toContain("find the bug")
  })

  it("strips mention tokens from the prompt passed to the agent", async () => {
    const deps = makeDeps()
    await preprocessMentions("@skill:skill_cite @agent:researcher do it", deps)
    expect(deps.dispatched[0].prompt).toBe("do it")
  })

  it("substitutes an error block when the agent reports ok:false", async () => {
    const deps = makeDeps({
      dispatchAgent: async (id) => ({ text: `boom from ${id}`, ok: false }),
    })
    const out = await preprocessMentions("@agent:researcher x", deps)
    expect(out.prompt).toContain('<agent id="researcher" status="error">')
    expect(out.prompt).toContain("boom from researcher")
  })

  it("substitutes an error block (never throws) when dispatch rejects", async () => {
    const deps = makeDeps({
      dispatchAgent: async () => {
        throw new Error("network down")
      },
    })
    const out = await preprocessMentions("@agent:researcher x", deps)
    expect(out.prompt).toContain('status="error"')
    expect(out.prompt).toContain("network down")
  })

  it("stringifies a non-Error rejection in the agent error block", async () => {
    const deps = makeDeps({
      dispatchAgent: async () => {
        throw "plain string failure"
      },
    })
    const out = await preprocessMentions("@agent:researcher x", deps)
    expect(out.prompt).toContain('status="error"')
    expect(out.prompt).toContain("plain string failure")
  })

  it("warns on an unknown agent and leaves the token in place", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("@agent:ghost help", deps)
    expect(deps.dispatched).toEqual([])
    expect(deps.notices[0]).toMatch(/Unknown agent "ghost"/)
    expect(out.prompt).toContain("@agent:ghost")
  })

  it("handles a skill and an agent together", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("@skill:skill_concise @agent:code-reviewer review", deps)
    expect(deps.enabled).toEqual(["skill_concise"])
    expect(deps.dispatched).toEqual([{ id: "code-reviewer", prompt: "review" }])
    expect(out.prompt).toContain('<agent id="code-reviewer">')
    expect(out.prompt).not.toContain("@skill:")
  })

  it("replaces overlapping prefix agent ids without corrupting longer ids (P26)", async () => {
    const deps = makeDeps({
      knownAgentIds: async () => new Set(["dev", "devops"]),
      dispatchAgent: async (id) => ({ text: `out:${id}`, ok: true }),
    })
    const out = await preprocessMentions("ask @agent:dev and @agent:devops", deps)
    expect(out.prompt).toContain('<agent id="dev">\nout:dev\n</agent>')
    expect(out.prompt).toContain('<agent id="devops">\nout:devops\n</agent>')
    expect(out.prompt).not.toContain("</agent>ops")
  })

  it("resolves a friendly slug token to its real skill id", async () => {
    const deps = makeDeps()
    const out = await preprocessMentions("use @skill:cite here", deps)
    expect(deps.enabled).toEqual(["skill_cite"])
    expect(out.enabledSkills).toEqual(["skill_cite"])
    expect(out.prompt).toBe("use here")
  })

  describe("keeps every character outside the mention tokens (T14)", () => {
    const python = "def f():\n    if yes:\n        return 1\n\treturn 2  # spaced  comment"

    it("returns code with indentation, tabs and double spaces verbatim when there is no mention", async () => {
      expect((await preprocessMentions(python, makeDeps())).prompt).toBe(python)
      const path = "open ./My  Folder/a\tb.txt  please"
      expect((await preprocessMentions(path, makeDeps())).prompt).toBe(path)
    })

    it("strips a skill token without touching indentation elsewhere", async () => {
      const deps = makeDeps()
      const out = await preprocessMentions(`@skill:cite explain\n${python}`, deps)
      expect(deps.enabled).toEqual(["skill_cite"])
      expect(out.prompt).toBe(`explain\n${python}`)
    })

    it("keeps the separator a user typed before the token and the indentation it sits in", async () => {
      const deps = makeDeps()
      expect((await preprocessMentions("a  @skill:cite  b", deps)).prompt).toBe("a  b")
      expect((await preprocessMentions("    @skill:cite return 1", deps)).prompt).toBe(
        "    return 1"
      )
      expect((await preprocessMentions("    return 1  @skill:cite\nnext", deps)).prompt).toBe(
        "    return 1\nnext"
      )
    })

    it("removes a token that was alone on its line together with that line", async () => {
      const deps = makeDeps()
      expect((await preprocessMentions("first\n  @skill:cite\n    second", deps)).prompt).toBe(
        "first\n    second"
      )
      expect((await preprocessMentions("first\r\n@skill:cite\r\nsecond", deps)).prompt).toBe(
        "first\r\nsecond"
      )
      expect((await preprocessMentions("first\n@skill:cite", deps)).prompt).toBe("first")
    })

    it("gives the agent the code verbatim and substitutes its block in place", async () => {
      const deps = makeDeps()
      const out = await preprocessMentions(`@agent:researcher review\n${python}`, deps)
      expect(deps.dispatched).toEqual([{ id: "researcher", prompt: `review\n${python}` }])
      expect(out.prompt).toBe(
        `<agent id="researcher">\nresult of researcher\n</agent>\n review\n${python}`
      )
    })

    it("keeps an unknown agent token and the spacing around it", async () => {
      const out = await preprocessMentions("ask  @agent:ghost  now", makeDeps())
      expect(out.prompt).toBe("ask  @agent:ghost  now")
    })
  })

  it("does not query known ids when no tokens are present", async () => {
    let skillCalls = 0
    let agentCalls = 0
    const deps = makeDeps({
      skillIdsByToken: async () => {
        skillCalls++
        return new Map()
      },
      knownAgentIds: async () => {
        agentCalls++
        return new Set()
      },
    })
    await preprocessMentions("plain", deps)
    expect(skillCalls).toBe(0)
    expect(agentCalls).toBe(0)
  })
})
