---
"cognia-next": patch
---

A2UI turns no longer carry every standard component's starting descriptor in the system prompt: the section lists the component types and the agent fetches the descriptors it needs with a read-only tool, falling back to the inline list when a run does not carry that tool. The chart fallback rule is reworded so a chart without a matching component routes unambiguously.
