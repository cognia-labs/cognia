//! Cloud-neutral operations controller for Cognia server fleets.

mod agent_gateway;
mod api;
mod auth;
mod enrollment;
mod log_retention;
mod model;
mod store;

pub use agent_gateway::{AgentTiming, OperationSigner};
pub use api::{router, AppState};
pub use auth::{Authenticator, Claims, OidcAuthenticator, OidcConfig, TestAuthenticator};
pub use enrollment::{CertificateIssuer, IssuedCertificate, RcgenCertificateIssuer};
pub use log_retention::enforce_log_retention;
pub use model::*;
pub use store::{InMemoryStore, PgStore, Store, StoreError};
