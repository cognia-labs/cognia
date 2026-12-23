---
"cognia-next": patch
---

Dify workflow import: references now use the names Cognia's nodes return, so an imported workflow reads its model text, HTTP status, extracted parameters, tool results and loop items instead of nothing; the import stops and names any Dify reference that has no counterpart, and warns where the counterpart differs.
