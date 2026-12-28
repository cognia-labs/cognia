---
"cognia-next": major
"@cognia/plugin-sdk": minor
---

The old low-level desktop calls are gone from the plugin API: `ctx.automation.click`, `type`, `keys`, `paste`, `drag`, `scroll`, `mouseMove`, `mouseButton`, `holdKey`, `find`, `launchApp` and `windowOp`. They acted on raw screen positions without checking what was there. Plugins read an application with `getAppState` and act on what they saw with `performAction`, which can also be cancelled with an `AbortSignal`. `capabilities().operations.windowOp` is gone with them. The setting for pasting long text is gone as well: text is always typed.
