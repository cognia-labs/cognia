---
"cognia-next": patch
---

A referenced record whose copy could not be checked against the original (read from this device's copy while the host was out of reach, or whose check could not run) is now marked "Unverified" with the time it was taken and a re-check control, instead of looking current. A refresh that can only read an unverifiable copy keeps the checked one, and a failed check no longer clears a chip's "changed" mark.
