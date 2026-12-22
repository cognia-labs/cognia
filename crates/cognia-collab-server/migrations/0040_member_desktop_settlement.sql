-- ADR-0276 §7: a desktop the organization's own Host runs settles by a usage
-- receipt without a price; a provider that charges money still needs its final
-- bill. Every boot replays this file.
ALTER TABLE member_desktop_allocations
    ADD COLUMN IF NOT EXISTS settlement_kind TEXT NOT NULL DEFAULT 'vendor_bill';
ALTER TABLE member_desktop_allocations
    ADD COLUMN IF NOT EXISTS usage_receipt JSONB;

ALTER TABLE member_desktop_allocations DROP CONSTRAINT IF EXISTS member_desktop_settlement_kind_check;
ALTER TABLE member_desktop_allocations ADD CONSTRAINT member_desktop_settlement_kind_check
    CHECK (CASE settlement_kind
        WHEN 'usage' THEN provider_account_ref = 'host:' || host_id AND quote_max_cents = 0
        WHEN 'vendor_bill' THEN provider_account_ref <> 'host:' || host_id AND usage_receipt IS NULL
        ELSE FALSE
    END);

-- Settled releases the member's quota, so it takes the evidence of its kind.
ALTER TABLE member_desktop_allocations DROP CONSTRAINT IF EXISTS member_desktop_settled_evidence_check;
ALTER TABLE member_desktop_allocations ADD CONSTRAINT member_desktop_settled_evidence_check
    CHECK (state <> 'settled' OR (
        provider_destroy_receipt IS NOT NULL
        AND (settlement_kind <> 'usage' OR usage_receipt IS NOT NULL)
    ));
