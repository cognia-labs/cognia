//! Operating-system proxy discovery (macOS `scutil --proxy`, Windows
//! `Internet Settings` registry, Linux GNOME `gsettings`).
//!
//! All OS parsers are pure functions over command output so they are unit-tested
//! across every platform regardless of the host OS running `cargo test`.
//! Live discovery runs best-effort and never panics or fails `proxy_detect`.

use serde::{Deserialize, Serialize};

/// A single `host:port` endpoint reported by the operating system.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyEndpoint {
    pub host: String,
    pub port: u16,
}

/// Which OS subsystem supplied a [`SystemProxySnapshot`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SystemProxySource {
    MacosScutil,
    WindowsRegistry,
    LinuxGsettings,
    Env,
    None,
}

/// Sanitized snapshot of the OS system proxy configuration. Never holds
/// credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxySnapshot {
    pub source: SystemProxySource,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http: Option<SystemProxyEndpoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub https: Option<SystemProxyEndpoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socks: Option<SystemProxyEndpoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pac_url: Option<String>,
    /// The entries as the system spells them. Its syntax is wider than the
    /// app's; `importBypassEntries` in `lib/network/proxy-config.ts` converts
    /// what has an equivalent and names the rest.
    #[serde(default)]
    pub bypass: Vec<String>,
}

impl Default for SystemProxySnapshot {
    fn default() -> Self {
        Self {
            source: SystemProxySource::None,
            enabled: false,
            http: None,
            https: None,
            socks: None,
            pac_url: None,
            bypass: Vec::new(),
        }
    }
}

fn clean_host(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim_start_matches('[')
        .trim_end_matches(']');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_port(raw: &str) -> Option<u16> {
    let n: u16 = raw.trim().trim_matches('"').trim_matches('\'').parse().ok()?;
    (n > 0).then_some(n)
}

fn sanitize_pac_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(parsed.to_string())
}

fn parse_host_port_pair(raw: &str) -> Option<SystemProxyEndpoint> {
    let mut cleaned = raw
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_start_matches("socks5://")
        .trim_start_matches("socks://");
    // Strip any embedded `user:pass@` credentials before extracting host:port.
    if let Some((_, after_at)) = cleaned.rsplit_once('@') {
        cleaned = after_at;
    }
    // Strip any trailing path/query.
    if let Some((before_slash, _)) = cleaned.split_once('/') {
        cleaned = before_slash;
    }
    let (host, port_str) = cleaned.rsplit_once(':')?;
    let host = clean_host(host)?;
    if host.contains('@') || host.contains(char::is_whitespace) {
        return None;
    }
    Some(SystemProxyEndpoint {
        host,
        port: parse_port(port_str)?,
    })
}

/// Parse `scutil --proxy` output on macOS.
///
/// Example input:
/// ```text
/// <dictionary> {
///   ExceptionsList : <array> {
///     0 : *.local
///     1 : 169.254/16
///   }
///   HTTPEnable : 1
///   HTTPPort : 7897
///   HTTPProxy : 127.0.0.1
///   HTTPSEnable : 1
///   HTTPSPort : 7897
///   HTTPSProxy : 127.0.0.1
///   SOCKSEnable : 1
///   SOCKSPort : 7897
///   SOCKSProxy : 127.0.0.1
/// }
/// ```
pub fn parse_macos_scutil_proxy(output: &str) -> SystemProxySnapshot {
    let mut http_enable = false;
    let mut http_host: Option<String> = None;
    let mut http_port: Option<u16> = None;

    let mut https_enable = false;
    let mut https_host: Option<String> = None;
    let mut https_port: Option<u16> = None;

    let mut socks_enable = false;
    let mut socks_host: Option<String> = None;
    let mut socks_port: Option<u16> = None;

    let mut pac_enable = false;
    let mut pac_url: Option<String> = None;

    let mut bypass = Vec::new();
    let mut in_exceptions = false;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = line.split_once(':') {
                let entry = val.trim();
                if !entry.is_empty() {
                    bypass.push(entry.to_string());
                }
            }
            continue;
        }
        let Some((key_raw, val_raw)) = line.split_once(':') else {
            continue;
        };
        let key = key_raw.trim();
        let val = val_raw.trim();
        match key {
            "ExceptionsList" if val.contains('<') => {
                in_exceptions = true;
            }
            "HTTPEnable" => http_enable = val == "1",
            "HTTPProxy" => http_host = clean_host(val),
            "HTTPPort" => http_port = parse_port(val),
            "HTTPSEnable" => https_enable = val == "1",
            "HTTPSProxy" => https_host = clean_host(val),
            "HTTPSPort" => https_port = parse_port(val),
            "SOCKSEnable" => socks_enable = val == "1",
            "SOCKSProxy" => socks_host = clean_host(val),
            "SOCKSPort" => socks_port = parse_port(val),
            "ProxyAutoConfigEnable" => pac_enable = val == "1",
            "ProxyAutoConfigURLString" => {
                pac_url = sanitize_pac_url(val);
            }
            _ => {}
        }
    }

    let http = if http_enable {
        http_host.zip(http_port).map(|(host, port)| SystemProxyEndpoint { host, port })
    } else {
        None
    };
    let https = if https_enable {
        https_host.zip(https_port).map(|(host, port)| SystemProxyEndpoint { host, port })
    } else {
        None
    };
    let socks = if socks_enable {
        socks_host.zip(socks_port).map(|(host, port)| SystemProxyEndpoint { host, port })
    } else {
        None
    };
    let pac_url = if pac_enable { pac_url } else { None };
    let enabled = http.is_some() || https.is_some() || socks.is_some() || pac_url.is_some();

    SystemProxySnapshot {
        source: SystemProxySource::MacosScutil,
        enabled,
        http,
        https,
        socks,
        pac_url,
        bypass,
    }
}

/// Parse `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output.
pub fn parse_windows_internet_settings(output: &str) -> SystemProxySnapshot {
    let mut proxy_enable = false;
    let mut proxy_server: Option<String> = None;
    let mut pac_url: Option<String> = None;
    let mut bypass = Vec::new();

    for raw_line in output.lines() {
        let line = raw_line.trim();
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let name = parts[0];
        // Value starts after the REG_* type token (index 2..).
        let value = parts[2..].join(" ");
        match name {
            "ProxyEnable" => {
                proxy_enable = value == "0x1" || value == "1";
            }
            "ProxyServer" => {
                if !value.trim().is_empty() {
                    proxy_server = Some(value.trim().to_string());
                }
            }
            "AutoConfigURL" => {
                pac_url = sanitize_pac_url(&value);
            }
            "ProxyOverride" => {
                for entry in value.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                    bypass.push(entry.to_string());
                }
            }
            _ => {}
        }
    }

    let mut http = None;
    let mut https = None;
    let mut socks = None;

    if proxy_enable {
        if let Some(server) = proxy_server {
            if server.contains('=') {
                for segment in server.split(';') {
                    let Some((scheme, target)) = segment.split_once('=') else {
                        continue;
                    };
                    let Some(ep) = parse_host_port_pair(target) else {
                        continue;
                    };
                    match scheme.trim().to_ascii_lowercase().as_str() {
                        "http" => http = Some(ep),
                        "https" => https = Some(ep),
                        "socks" | "socks5" => socks = Some(ep),
                        _ => {}
                    }
                }
            } else if let Some(ep) = parse_host_port_pair(&server) {
                http = Some(ep.clone());
                https = Some(ep);
            }
        }
    }

    let enabled = http.is_some() || https.is_some() || socks.is_some() || pac_url.is_some();
    SystemProxySnapshot {
        source: SystemProxySource::WindowsRegistry,
        enabled,
        http,
        https,
        socks,
        pac_url,
        bypass,
    }
}

/// Parse `gsettings list-recursively org.gnome.system.proxy`: one
/// `<schema> <key> <value>` line per setting, child schemas included.
pub fn parse_linux_gsettings(output: &str) -> SystemProxySnapshot {
    const SCHEMA: &str = "org.gnome.system.proxy";
    let get = |schema: &str, key: &str| {
        output
            .lines()
            .filter_map(|line| line.trim().split_once(' '))
            .filter(|(name, _)| name.strip_prefix(SCHEMA) == Some(schema))
            .find_map(|(_, rest)| {
                let (name, value) = rest.split_once(' ')?;
                (name == key).then(|| value.trim())
            })
            .unwrap_or_default()
    };
    let mode = get("", "mode");
    let endpoint = |schema: &str| {
        clean_host(get(schema, "host"))
            .zip(parse_port(get(schema, "port")))
            .map(|(host, port)| SystemProxyEndpoint { host, port })
    };
    // An empty list is printed with its type, `@as []`.
    let ignore_hosts = get("", "ignore-hosts").trim_start_matches("@as");
    let clean_mode = mode.trim_matches('\'').trim_matches('"');
    let bypass: Vec<String> = ignore_hosts
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|s| s.trim().trim_matches('\'').trim_matches('"').to_string())
        .filter(|s| !s.is_empty())
        .collect();

    if clean_mode == "auto" {
        let pac = sanitize_pac_url(get("", "autoconfig-url"));
        return SystemProxySnapshot {
            source: SystemProxySource::LinuxGsettings,
            enabled: pac.is_some(),
            http: None,
            https: None,
            socks: None,
            pac_url: pac,
            bypass,
        };
    }
    if clean_mode != "manual" {
        return SystemProxySnapshot {
            source: SystemProxySource::LinuxGsettings,
            enabled: false,
            http: None,
            https: None,
            socks: None,
            pac_url: None,
            bypass,
        };
    }

    let http = endpoint(".http");
    let https = endpoint(".https");
    let socks = endpoint(".socks");
    let enabled = http.is_some() || https.is_some() || socks.is_some();

    SystemProxySnapshot {
        source: SystemProxySource::LinuxGsettings,
        enabled,
        http,
        https,
        socks,
        pac_url: None,
        bypass,
    }
}

/// Best-effort read of the host operating system's configured proxy settings.
/// Runs synchronously via OS tooling and never panics; call inside
/// `spawn_blocking` from async contexts.
pub fn read_system_proxy() -> SystemProxySnapshot {
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("scutil").arg("--proxy").output() {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                return parse_macos_scutil_proxy(&text);
            }
        }
        SystemProxySnapshot::default()
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(output) = std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                return parse_windows_internet_settings(&text);
            }
        }
        SystemProxySnapshot::default()
    }

    #[cfg(target_os = "linux")]
    {
        // One command for the whole tree. Asking key by key starts nine.
        if let Ok(output) = std::process::Command::new("gsettings")
            .args(["list-recursively", "org.gnome.system.proxy"])
            .output()
        {
            if output.status.success() {
                return parse_linux_gsettings(&String::from_utf8_lossy(&output.stdout));
            }
        }
        SystemProxySnapshot::default()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        SystemProxySnapshot::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_macos_scutil_enabled_proxies_and_bypass() {
        let sample = r#"
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
  SOCKSPort : 7898
  SOCKSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:7897/proxy.pac
}
"#;
        let snap = parse_macos_scutil_proxy(sample);
        assert_eq!(snap.source, SystemProxySource::MacosScutil);
        assert!(snap.enabled);
        assert_eq!(
            snap.http,
            Some(SystemProxyEndpoint {
                host: "127.0.0.1".into(),
                port: 7897
            })
        );
        assert_eq!(
            snap.https,
            Some(SystemProxyEndpoint {
                host: "127.0.0.1".into(),
                port: 7897
            })
        );
        assert_eq!(snap.socks, None);
        assert_eq!(
            snap.pac_url.as_deref(),
            Some("http://127.0.0.1:7897/proxy.pac")
        );
        assert_eq!(snap.bypass, vec!["*.local", "169.254/16", "localhost"]);
    }

    #[test]
    fn parses_windows_registry_single_and_per_scheme_proxy() {
        let single = r#"
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;<local>
"#;
        let snap = parse_windows_internet_settings(single);
        assert_eq!(snap.source, SystemProxySource::WindowsRegistry);
        assert!(snap.enabled);
        assert_eq!(snap.http.as_ref().map(|e| e.port), Some(7890));
        assert_eq!(snap.https.as_ref().map(|e| e.port), Some(7890));
        assert_eq!(snap.bypass, vec!["localhost", "127.*", "<local>"]);

        let multi = r#"
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
"#;
        let snap2 = parse_windows_internet_settings(multi);
        assert_eq!(snap2.http.as_ref().map(|e| e.port), Some(8080));
        assert_eq!(snap2.https.as_ref().map(|e| e.port), Some(8443));
        assert_eq!(snap2.socks.as_ref().map(|e| e.port), Some(1080));
    }

    #[test]
    fn parses_linux_gsettings_manual_and_none() {
        let listing = |mode: &str, hosts: &str| {
            format!(
                "org.gnome.system.proxy autoconfig-url ''\n\
                 org.gnome.system.proxy ignore-hosts {hosts}\n\
                 org.gnome.system.proxy mode '{mode}'\n\
                 org.gnome.system.proxy use-same-proxy true\n\
                 org.gnome.system.proxy.ftp host 'ftp.corp'\n\
                 org.gnome.system.proxy.ftp port 21\n\
                 org.gnome.system.proxy.http authentication-password 'secret'\n\
                 org.gnome.system.proxy.http host '127.0.0.1'\n\
                 org.gnome.system.proxy.http port 7890\n\
                 org.gnome.system.proxy.https host '127.0.0.1'\n\
                 org.gnome.system.proxy.https port 7891\n\
                 org.gnome.system.proxy.socks host ''\n\
                 org.gnome.system.proxy.socks port 0\n"
            )
        };
        let snap = parse_linux_gsettings(&listing("manual", "['localhost', '127.0.0.0/8']"));
        assert_eq!(snap.source, SystemProxySource::LinuxGsettings);
        assert!(snap.enabled);
        assert_eq!(snap.http.as_ref().map(|e| e.port), Some(7890));
        assert_eq!(snap.https.as_ref().map(|e| e.port), Some(7891));
        assert_eq!(snap.socks, None);
        assert_eq!(snap.bypass, vec!["localhost", "127.0.0.0/8"]);

        let off = parse_linux_gsettings(&listing("none", "@as []"));
        assert!(off.bypass.is_empty());
        assert!(!off.enabled);
        assert_eq!(off.http, None);
    }

    #[test]
    fn strips_credentials_from_pac_urls_and_windows_proxy_server() {
        let sample = r#"
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http://alice:hunter2@proxy.corp:8080/path
    AutoConfigURL  REG_SZ    http://bob:secret@pac.corp/wpad.dat?token=xyz
"#;
        let snap = parse_windows_internet_settings(sample);
        assert_eq!(snap.http.as_ref().map(|e| e.host.as_str()), Some("proxy.corp"));
        assert_eq!(snap.http.as_ref().map(|e| e.port), Some(8080));
        assert_eq!(snap.pac_url.as_deref(), Some("http://pac.corp/wpad.dat"));
        let json = serde_json::to_string(&snap).unwrap();
        assert!(!json.contains("hunter2"));
        assert!(!json.contains("secret"));
        assert!(!json.contains("token=xyz"));
    }
}
