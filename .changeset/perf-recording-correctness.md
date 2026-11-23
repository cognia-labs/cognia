---
"cognia-next": patch
---

Performance captures keep every spike when they record at a slower interval than the source samples, keep the frames that arrived just before you stop, and show a capture that ran out of storage at stop as failed instead of ready. Captures from the same machine now compare across builds and memory use, the desktop and mobile WebViews are named as such, an exported and re-imported capture keeps its coverage, and the headless Host reports CPU the same way as the desktop. Captures recorded before this update show their coverage as unknown and are not compared with new ones.
