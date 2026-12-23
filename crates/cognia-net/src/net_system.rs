//! What the operating system knows about the machine's links, where a name or a
//! well-known file would only be a guess. `None` always means "not known here".

use std::net::{IpAddr, UdpSocket};

/// The local address the default route sends from.
///
/// Connecting a UDP socket only makes the kernel pick a route; nothing is sent.
/// The peers are documentation addresses (RFC 5737, RFC 3849).
pub(crate) fn primary_address() -> Option<IpAddr> {
    [("0.0.0.0:0", "192.0.2.1:9"), ("[::]:0", "[2001:db8::1]:9")]
        .into_iter()
        .find_map(|(local, peer)| {
            let socket = UdpSocket::bind(local).ok()?;
            socket.connect(peer).ok()?;
            let address = socket.local_addr().ok()?.ip();
            (!address.is_unspecified() && !address.is_loopback()).then_some(address)
        })
}

pub(crate) use platform::{dns_servers, LinkTypes};

#[cfg(target_os = "macos")]
mod platform {
    use std::collections::HashMap;

    use system_configuration::core_foundation::array::CFArray;
    use system_configuration::core_foundation::base::{CFType, TCFType, ToVoid};
    use system_configuration::core_foundation::dictionary::CFDictionary;
    use system_configuration::core_foundation::propertylist::CFPropertyList;
    use system_configuration::core_foundation::string::CFString;
    use system_configuration::dynamic_store::SCDynamicStoreBuilder;
    use system_configuration::network_configuration::{get_interfaces, SCNetworkInterfaceType};

    /// Which hardware ports are Wi-Fi. `en0` is on a laptop and is not on a
    /// desktop Mac with an Ethernet port.
    pub(crate) struct LinkTypes(HashMap<String, bool>);

    impl LinkTypes {
        pub(crate) fn read() -> Self {
            Self(
                get_interfaces()
                    .iter()
                    .filter_map(|interface| {
                        let wireless = matches!(
                            interface.interface_type(),
                            Some(SCNetworkInterfaceType::IEEE80211)
                        );
                        Some((interface.bsd_name()?.to_string(), wireless))
                    })
                    .collect(),
            )
        }

        pub(crate) fn wireless(&self, name: &str) -> Option<bool> {
            self.0.get(name).copied()
        }
    }

    /// The resolvers of the primary service. `/etc/resolv.conf` is written for
    /// compatibility only; macOS does not resolve through it.
    pub(crate) fn dns_servers() -> Option<Vec<String>> {
        let settings = SCDynamicStoreBuilder::new("cognia-net")
            .build()?
            .get("State:/Network/Global/DNS")
            .and_then(CFPropertyList::downcast_into::<CFDictionary>)?;
        let key = CFString::from_static_string("ServerAddresses");
        // SAFETY: the dictionary owns its values for as long as it lives, and
        // both wraps retain what they are given (the get rule).
        let addresses = settings
            .find(key.to_void())
            .map(|value| unsafe { CFType::wrap_under_get_rule(*value) })
            .and_then(CFType::downcast_into::<CFArray>)?;
        Some(
            addresses
                .iter()
                .filter_map(|value| {
                    unsafe { CFType::wrap_under_get_rule(*value) }.downcast_into::<CFString>()
                })
                .map(|address| address.to_string())
                .collect(),
        )
    }
}

#[cfg(target_os = "linux")]
mod platform {
    pub(crate) struct LinkTypes;

    impl LinkTypes {
        pub(crate) fn read() -> Self {
            Self
        }

        pub(crate) fn wireless(&self, name: &str) -> Option<bool> {
            let link = std::path::Path::new("/sys/class/net").join(name);
            link.exists().then(|| link.join("wireless").exists())
        }
    }

    /// On a systemd-resolved host this is its local stub, which is what
    /// programs ask.
    pub(crate) fn dns_servers() -> Option<Vec<String>> {
        std::fs::read_to_string("/etc/resolv.conf")
            .ok()
            .map(|text| super::parse_resolv_conf_dns(&text))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    pub(crate) struct LinkTypes;

    impl LinkTypes {
        pub(crate) fn read() -> Self {
            Self
        }

        pub(crate) fn wireless(&self, _name: &str) -> Option<bool> {
            None
        }
    }

    pub(crate) fn dns_servers() -> Option<Vec<String>> {
        None
    }
}

/// Parse DNS server IP strings from `/etc/resolv.conf`.
#[cfg(any(target_os = "linux", test))]
fn parse_resolv_conf_dns(content: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in content.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() != Some("nameserver") {
            continue;
        }
        if let Some(ip) = parts.next() {
            if !out.iter().any(|existing| existing == ip) {
                out.push(ip.to_string());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_resolv_conf_nameservers_deduped() {
        let conf = "# nameserver 9.9.9.9\n; note\nsearch corp.example\nnameserver 223.5.5.5\n\
                    nameserver 1.1.1.1\nnameserver 223.5.5.5\n";
        assert_eq!(parse_resolv_conf_dns(conf), ["223.5.5.5", "1.1.1.1"]);
    }

    #[test]
    fn reads_this_machine_without_panicking() {
        if let Some(address) = primary_address() {
            assert!(!address.is_loopback());
        }
        for server in dns_servers().unwrap_or_default() {
            assert!(!server.is_empty());
        }
        assert_eq!(LinkTypes::read().wireless("no-such-interface"), None);
    }
}
