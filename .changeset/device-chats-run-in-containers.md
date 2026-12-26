---
"cognia-next": minor
---

On an always-on Host, a chat you send from a phone or a web page now runs its commands and file changes in the project's container, like the Host's Bots and scheduled tasks. Before, they ran directly on the Host.

- If the Host has no containers switched on, the commands are refused and the answer says what to change. Switch runtime environments on, or turn on "Run as host processes on an always-on host" in the project's runtime environment.
- That setting now reaches the Host. When you change a project's runtime environment on a phone, a web page or a desktop that is connected to the Host, the Host takes it over after you approve. Before, it stayed on your device and the Host never saw it. It also goes along when you move a project or continue a chat on an always-on Host.
- A desktop Host is not affected: its chats keep the sandbox setting you chose. If you chose one, the sandboxed tools of a chat from a phone or a web page now run on the Host. Before, they could only fail.
