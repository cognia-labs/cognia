---
"cognia-next": minor
---

You can now install, update and uninstall plugins from a phone or a web page. The change happens on the Host you are connected to, including a server Host with no desktop app.

- Installing shows the same review as on the desktop. It also says when a plugin's code will run on the Host without a sandbox, and approving the install trusts it to run there.
- A server Host remembers that trust after a restart. Uninstalling a plugin withdraws it everywhere, so installing it again asks again.
- The owner's device needs no extra step. Any other device that asks shows a code to approve on the Host or on a device that manages it.
- When something can't be done from the device, the page says why: no Host is connected, the Host is offline or too old, the device may not manage it, or the plugin doesn't run on that kind of Host.
- A plugin installed this way starts with its default settings. They can't be changed from the device yet.

Also fixed on a server Host:

- Skills that a plugin ships as files now work there and in the command-line app. They were silently left out before.
- A plugin that supports running without a screen no longer fails to start because it also adds a quick action, menu or panel.
- Your phone or web page shows which of the Host's plugins are running. All of them used to read "Disabled".
