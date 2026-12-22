-- `?updatedSince=` on the issue, plan and run listings: a client that already
-- holds the rest asks only for what was written since. Without these an organization's
-- whole table is scanned to answer "nothing changed".
CREATE INDEX IF NOT EXISTS issues_org_updated ON issues (org_id, updated_at);
CREATE INDEX IF NOT EXISTS plans_org_updated  ON plans  (org_id, updated_at);
CREATE INDEX IF NOT EXISTS runs_org_updated   ON runs   (org_id, updated_at);
