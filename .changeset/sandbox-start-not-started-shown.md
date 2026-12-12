---
"cognia-next": patch
---

A run that waited for sandbox capacity and then did not start (its queue deadline passed, or it was cancelled) now says so and why, instead of showing "Waiting for capacity" forever, and the phone's agent detail shows where the last run landed, with the queue position and reason written out.
