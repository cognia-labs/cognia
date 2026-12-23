# Computer-use recovery playbook

Concrete responses to the failure modes you'll actually hit. The rule behind all of them: re-observe with `get_app_state` before you re-act.

## Failure → response

| Symptom | Likely cause | Do this |
| --- | --- | --- |
| The action had no effect | Wrong element, or it was not ready yet | Read the state; find the element again with `query_elements`; act on its new handle |
| The turn token was refused or expired | It was already used, or the app changed | Read the state and use the new token; never reuse the old one |
| Focus or geometry was refused | The window or control is not where the state said | `perform_action` with a `focus` action on the element's handle, then read the state again |
| Unexpected dialog or popup | Permission prompt, autosave, "are you sure?" | Read it; decide deliberately; never blind-Enter |
| The app is still loading | Slow network or a heavy app | `wait`, then read the state; don't stack actions on an unsettled UI |
| Text went into the wrong field | Focus wasn't where you assumed | Clear it if that is safe; focus the intended field; type again |
| No element for a control you can see | Canvas, game, remote desktop, custom drawing | `find_text` or `click_text` on the current state; `zoom` if it is too small to read |
| The app crashed or its window is gone | Hard failure | Stop; report the state; don't relaunch and retry blindly |

## Destructive-action checklist (confirm before, every time)
- Send / post / submit to a person or service
- Delete / overwrite / move files; empty trash; uninstall
- Purchase / payment / irreversible transaction
- Change system settings, permissions, or credentials

Reversible-in-one-step (read, scroll, navigate, open) needs no confirmation.
The host owns the approval prompt and the resulting capability grant. Never click
an approval dialog yourself, infer approval from silence, or continue when the
host denies or withholds the capability.

## The two-attempt rule
After two honest attempts at the same step fail, stop and report what's on screen. A third blind retry on a live machine is how real damage happens. A person looking at the screen resolves in seconds what more clicking won't.

## Stale state
A token, an element handle and a pixel position all belong to the state they came from. After any action, scroll, resize or reload, read the state again and take all three from the new one. When you must use a pixel, measure it on that state's screenshot.
