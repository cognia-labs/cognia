//! The Docker API proxy an always-on host reaches the daemon through
//! (ADR-0224).
//!
//! The host runs agent work in containers from its sandbox pool, so it needs
//! the Docker API, and the Docker API is root on the machine. A URL-prefix
//! filter (the `docker-socket-proxy` image this replaces) cannot tell a
//! hardened agent container from a privileged one with the host's root
//! filesystem mounted: both are `POST /containers/create`. This proxy reads
//! the bodies:
//!
//! - [`policy`] decides from the request alone (route, create bodies, list
//!   scoping) for the sandbox pool;
//! - [`compose`] does the same for the host-updates agent, which may recreate
//!   one Compose service and nothing else (ADR-0265 §1);
//! - [`desktop`] does the same for member desktops on an organization's Host
//!   (ADR-0276);
//! - [`proxy`] forwards to the daemon's Unix socket once the daemon confirms
//!   that a named container, exec, volume or network belongs to the role,
//!   and pipes the hijacked `attach` / `exec start` streams;
//! - [`config`] reads the Compose environment.

pub mod compose;
pub mod config;
pub mod desktop;
pub mod policy;
pub mod proxy;

/// Whom one proxy instance serves. Each instance has exactly one role, so a
/// client of one never reaches the other's routes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Role {
    /// `cognia-server`'s sandbox pool (ADR-0224, ADR-0183).
    Pool(policy::PoolPolicy),
    /// The host-updates agent (ADR-0265 §1).
    ComposeService(compose::ComposeServicePolicy),
    /// `cognia-server`'s member desktops (ADR-0276).
    Desktop(desktop::DesktopPolicy),
}

#[cfg(test)]
mod tests {
    use crate::policy::{DEPLOYMENT_LABEL, OWNER_LABEL, OWNER_VALUE};

    /// The proxy's labels are the ones the container backend stamps; a rename
    /// on one side without the other would refuse every container the pool
    /// creates.
    #[test]
    fn label_constants_match_the_container_backend() {
        use cognia_external_agent::container_backend as backend;
        assert_eq!(OWNER_LABEL, backend::OWNER_LABEL);
        assert_eq!(OWNER_VALUE, backend::OWNER_VALUE);
        assert_eq!(DEPLOYMENT_LABEL, backend::DEPLOYMENT_LABEL);
    }
}
