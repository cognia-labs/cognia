---
"cognia-next": minor
---

Squads: a member's execution binding now decides what its turns run on. A pinned deployment, credential or model role resolves to a concrete provider and model, and a deployment pool moves a rate-limited turn to the next deployment before any tool runs. A binding that cannot run blocks the Squad before the run starts, with a link to the member, the provider or the routing aliases. The binding editor picks deployments, credentials and pool members from your configured providers instead of free text. Remote workers match deployments and credentials by the same names the desktop uses.
