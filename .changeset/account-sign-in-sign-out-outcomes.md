---
"cognia-next": patch
---

Account: signing in and out of the cloud account now reports what actually happened, step by step. A sign-in whose profile cache could not be written keeps the session and fills the profile in later; a sign-out whose local clean-up failed still revokes the tokens, says which steps are left and finishes them on the next start, foreground or reconnect. The official sign-in names linked sign-ins and bot identities that conflict, wait for approval or could not be checked, and Account › Identity shows whether the desktop host knows who is signed in, with a retry for the same person. A sign-in refused because the profile belongs to someone else offers that person's sign-in or another profile instead of telling the owner to sign out, an invitation opened while the identity service is unreachable waits and continues once when the connection returns, and a cancelled sign-in no longer reports a late failure.
