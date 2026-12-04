---
"cognia-next": patch
---

Self-hosted collaboration server: once `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256` configures a Host credential, `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES` must give every credential a non-empty list of org ids, or `["*"]` for deployment-wide authority; startup fails and names the credential otherwise. Unscoped credentials are no longer deployment-wide.
