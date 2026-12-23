//! Host-neutral companion command execution (ADR-0196).
pub mod codeserver_host;
pub mod command_services;
pub mod companion_runtime;
pub mod deployment_id;
pub mod gateway_host;
pub mod headless;
pub mod mcp_oauth;
pub mod pair_invitation;
mod person_execution;
pub mod person_model;
pub mod project_environment;
pub mod route_tickets;
pub mod rpc;
pub mod rpc_host;
pub mod shell;
pub mod sidecar_runtime;
pub mod skill_transactions;

pub mod managed_desktop_operator;
pub mod managed_desktop_release;
pub mod managed_desktops;
#[cfg(unix)]
pub mod member_desktop_host;

pub mod delivery_admission;

pub mod managed_desktop_acceptance;
pub mod managed_desktop_handoff;
pub mod managed_desktop_results;

pub mod managed_desktop_handoff_operator;

pub mod remote_desktops;

pub use managed_desktops::qualification as managed_desktop_qualification;
