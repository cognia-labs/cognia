---
"cognia-next": patch
---

Removing a browser origin from the Host's allowed list now closes that browser's open connections and stops it being served right away, and a Host that missed a workspace's removal stops the runs placed there on its next standing check.
