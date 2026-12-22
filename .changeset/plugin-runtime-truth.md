---
"cognia-next": patch
---

Plugins follow the app more closely while they run: cancelling a WASM tool call stops that call, a Node plugin reads new settings and the new language as soon as they change, a VS Code extension whose restart fails is tried again until it starts or gives up, a Python plugin is told at once that a callback registration cannot work, a disabled plugin's titles leave the surfaces it decorated, and a plugin's latest error is the one that happened last.
