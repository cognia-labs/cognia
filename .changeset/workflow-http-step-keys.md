---
"cognia-next": minor
---

Workflow HTTP requests can sign in: choose a bearer token, a username and password, or an API key header in the step, and enter the key there. The key is stored encrypted on the machine that runs the workflow, is only ever sent to the site it was saved for, and never appears in the workflow, its exports or its run records. A paired phone or browser can store a key on its Host but cannot read one back. Dify requests with an API key now import, and ask for the key instead of being blocked. Extra request headers can be edited in the form too.
