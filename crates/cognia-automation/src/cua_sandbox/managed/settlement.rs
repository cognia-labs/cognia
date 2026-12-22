//! What a member desktop settles with (ADR-0276 §7).
//!
//! A provider that charges money settles with its own final bill. The Host
//! charges nothing, so a desktop it runs settles with a usage receipt: what the
//! desktop used, and what became of its container, network and disk. Neither
//! kind stands in for the other, and both are accepted only as proof that the
//! desktop is gone.

use serde::{Deserialize, Serialize};

use super::member_allocation::PersistenceMode;

/// The evidence a desktop's quota is released against. Fixed by the quote.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementKind {
    /// The Host's own record of use. Only for desktops the Host runs.
    Usage,
    /// The final bill of a provider that charges money.
    VendorBill,
}

impl SettlementKind {
    /// The one kind `provider_account_ref` may settle with. A provider cannot
    /// choose: letting a vendor desktop settle by usage would release its quota
    /// while money is still owed.
    pub fn required_for(provider_account_ref: &str, host_id: &str) -> Self {
        if !host_id.is_empty() && provider_account_ref == host_account_ref(host_id) {
            Self::Usage
        } else {
            Self::VendorBill
        }
    }
}

/// The account reference of the desktops `host_id` runs itself.
pub fn host_account_ref(host_id: &str) -> String {
    format!("host:{host_id}")
}

/// What became of a container or a network, as the Host observed it.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceDisposition {
    Removed,
    Unconfirmed,
}

/// What became of the disk, as the volume service reported it.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiskDisposition {
    /// Encrypted and closed; the member's files are kept.
    Closed,
    /// The key was deleted.
    Destroyed,
    Unconfirmed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageReceipt {
    pub receipt_id: String,
    pub provider_account_ref: String,
    pub provider_instance_id: String,
    pub data_generation: u64,
    pub cpu_millis: u64,
    pub memory_mib: u64,
    pub disk_mib: u64,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    /// The part of the interval the desktop was paused. It held its memory.
    pub paused_ms: i64,
    pub container: ResourceDisposition,
    pub network: ResourceDisposition,
    pub disk: DiskDisposition,
}

/// The allocation a usage receipt has to match.
pub struct UsageSubject<'a> {
    pub host_id: &'a str,
    pub provider_account_ref: &'a str,
    pub provider_instance_id: Option<&'a str>,
    pub data_generation: u64,
    pub persistence: PersistenceMode,
}

impl UsageReceipt {
    pub fn validate(&self, subject: &UsageSubject<'_>) -> Result<(), &'static str> {
        if self.receipt_id.trim().is_empty() {
            return Err("usage_receipt_id_missing");
        }
        if self.provider_account_ref != subject.provider_account_ref
            || self.provider_account_ref != host_account_ref(subject.host_id)
        {
            return Err("usage_receipt_not_from_this_host");
        }
        if subject.provider_instance_id != Some(self.provider_instance_id.as_str())
            || self.data_generation != subject.data_generation
        {
            return Err("usage_receipt_for_another_desktop");
        }
        if self.cpu_millis == 0 || self.memory_mib == 0 {
            return Err("usage_receipt_without_usage");
        }
        let elapsed = self.ended_at_ms.checked_sub(self.started_at_ms);
        if self.started_at_ms <= 0
            || elapsed.is_none_or(|ms| ms < 0 || self.paused_ms < 0 || self.paused_ms > ms)
        {
            return Err("usage_receipt_time_invalid");
        }
        if self.container != ResourceDisposition::Removed
            || self.network != ResourceDisposition::Removed
        {
            return Err("desktop_removal_unconfirmed");
        }
        match (subject.persistence, self.disk) {
            (_, DiskDisposition::Destroyed)
            | (PersistenceMode::EncryptedMemberVolume, DiskDisposition::Closed) => Ok(()),
            // An ephemeral disk was promised to disappear, not to be kept.
            (_, DiskDisposition::Closed | DiskDisposition::Unconfirmed) => {
                Err("desktop_disk_disposition_unconfirmed")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receipt() -> UsageReceipt {
        UsageReceipt {
            receipt_id: "use-1".into(),
            provider_account_ref: "host:h1".into(),
            provider_instance_id: "c-1".into(),
            data_generation: 2,
            cpu_millis: 2000,
            memory_mib: 2048,
            disk_mib: 10_240,
            started_at_ms: 1_000,
            ended_at_ms: 61_000,
            paused_ms: 10_000,
            container: ResourceDisposition::Removed,
            network: ResourceDisposition::Removed,
            disk: DiskDisposition::Closed,
        }
    }

    fn check(
        persistence: PersistenceMode,
        change: impl FnOnce(&mut UsageReceipt),
    ) -> Result<(), &'static str> {
        let mut receipt = receipt();
        change(&mut receipt);
        receipt.validate(&UsageSubject {
            host_id: "h1",
            provider_account_ref: "host:h1",
            provider_instance_id: Some("c-1"),
            data_generation: 2,
            persistence,
        })
    }

    #[test]
    fn the_account_decides_the_kind() {
        assert_eq!(
            SettlementKind::required_for("host:h1", "h1"),
            SettlementKind::Usage
        );
        for (account, host) in [("host:h2", "h1"), ("e2b:team", "h1"), ("host:", "")] {
            assert_eq!(
                SettlementKind::required_for(account, host),
                SettlementKind::VendorBill
            );
        }
    }

    #[test]
    fn a_receipt_needs_the_desktop_it_names_to_be_gone() {
        let member = PersistenceMode::EncryptedMemberVolume;
        assert_eq!(check(member, |_| ()), Ok(()));
        assert_eq!(
            check(member, |r| r.disk = DiskDisposition::Destroyed),
            Ok(())
        );
        for (change, error) in [
            (
                (|r| r.receipt_id = " ".into()) as fn(&mut UsageReceipt),
                "usage_receipt_id_missing",
            ),
            (
                |r| r.provider_account_ref = "host:h2".into(),
                "usage_receipt_not_from_this_host",
            ),
            (
                |r| r.provider_instance_id = "c-2".into(),
                "usage_receipt_for_another_desktop",
            ),
            (
                |r| r.data_generation = 1,
                "usage_receipt_for_another_desktop",
            ),
            (|r| r.memory_mib = 0, "usage_receipt_without_usage"),
            (|r| r.ended_at_ms = 0, "usage_receipt_time_invalid"),
            (|r| r.paused_ms = 60_001, "usage_receipt_time_invalid"),
            (
                |r| r.container = ResourceDisposition::Unconfirmed,
                "desktop_removal_unconfirmed",
            ),
            (
                |r| r.network = ResourceDisposition::Unconfirmed,
                "desktop_removal_unconfirmed",
            ),
            (
                |r| r.disk = DiskDisposition::Unconfirmed,
                "desktop_disk_disposition_unconfirmed",
            ),
        ] {
            assert_eq!(check(member, change), Err(error));
        }
    }

    #[test]
    fn an_ephemeral_disk_has_to_be_destroyed() {
        let ephemeral = PersistenceMode::EphemeralAckByOwner;
        assert_eq!(
            check(ephemeral, |_| ()),
            Err("desktop_disk_disposition_unconfirmed")
        );
        assert_eq!(
            check(ephemeral, |r| r.disk = DiskDisposition::Destroyed),
            Ok(())
        );
    }
}
