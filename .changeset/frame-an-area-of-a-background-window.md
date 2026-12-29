---
"cognia-next": minor
---

When a selected background window (macOS) has several equal controls, you can now show which one you mean. Choose "Frame an area" in the attach menu or the Inspector and draw around it. The assistant then uses the control inside the area, and checks the result of a click there, even if the application redraws the label. Only the position is kept: no picture is taken, and no text from the window goes to the model. The area moves with the window and is dropped when the window changes size. Without an area, a click whose result could show in several places is no longer sent.
