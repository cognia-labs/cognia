---
"cognia-next": patch
---

Workflows with a Code step can be published. The step already runs in a sandbox that cannot reach the app, the network or files, and publishing no longer refuses it. Its 32 MB memory limit now really holds, for the script together with its inputs and result, and the custom reducer of the Aggregate step follows the same limits. A script that runs too long, uses too much memory or returns something that cannot be stored now says so.
