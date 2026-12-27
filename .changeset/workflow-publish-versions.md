---
"cognia-next": patch
---

Publishing, restoring and importing workflows keep what they are told to keep. Publish and Promote now apply the same promotion gate and publish exactly the version that was checked; "Roll back" is offered only for versions that were in production. Restoring a version, importing a file or replacing a workflow replaces all of its content instead of leaving parts of the old one behind, never overwrites a save made elsewhere, and answers a read-only workflow with an explanation. Exported version archives can be imported again, node settings the editor does not show are no longer dropped when it saves, and deleting the newest version can no longer make a later version answer to its id.
