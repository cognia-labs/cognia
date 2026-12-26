//! Agent-first client for the loopback-only Headless service plane.

mod skills_installer;
mod storage;

use std::fmt;
use std::fs;
use std::io::{self, Read};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::Result;
use cognia_companion_contract::command_manifest::{CATALOG_HASH, CONTRACT_VERSION};
use comfy_table::{presets::UTF8_FULL, Table};
use rustls::pki_types::{pem::PemObject, CertificateDer, ServerName};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tungstenite::{HandshakeError, Message};
use url::{Host, Url};
use uuid::Uuid;

use crate::cli::{
    HostCallFormat, HostCommand, HostListFormat, HostSchemaFormat, HostSkillKind, HostSkillsCommand,
};
use crate::shared::stdout::quiet;
use crate::ui::RuntimeUi;

const CATALOG_BYTES: &[u8] = cognia_headless_contract::EMBEDDED_CATALOG_BYTES;
static HEADLESS_CONTRACT: OnceLock<Result<cognia_headless_contract::HeadlessContract, String>> =
    OnceLock::new();
const HOST_SKILL: &str = include_str!("../../assets/skills/cognia-host/SKILL.md");
const HOST_OUTPUT_REFERENCE: &str =
    include_str!("../../assets/skills/cognia-host/references/output-contract.md");
const HOST_SESSIONS_SKILL: &str = include_str!("../../assets/skills/cognia-host-sessions/SKILL.md");
const HOST_AGENTS_SKILL: &str = include_str!("../../assets/skills/cognia-host-agents/SKILL.md");
const HOST_TASKS_SKILL: &str = include_str!("../../assets/skills/cognia-host-tasks/SKILL.md");
const HOST_AUTOMATION_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-automation/SKILL.md");
const HOST_CONNECTORS_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-connectors/SKILL.md");
const HOST_EXTENSIONS_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-extensions/SKILL.md");
const HOST_KNOWLEDGE_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-knowledge/SKILL.md");
const HOST_DEVELOPMENT_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-development/SKILL.md");
const HOST_SYSTEM_SKILL: &str = include_str!("../../assets/skills/cognia-host-system/SKILL.md");
const HOST_OBSERVE_SKILL: &str = include_str!("../../assets/skills/cognia-host-observe/SKILL.md");
const HOST_SAFE_GIT_SKILL: &str = include_str!("../../assets/skills/cognia-host-safe-git/SKILL.md");
const HOST_AGENT_INCIDENT_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-agent-incident/SKILL.md");
const HOST_BACKUP_RECOVERY_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-backup-recovery/SKILL.md");
const HOST_EXTENSION_ROLLOUT_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-extension-rollout/SKILL.md");
const HOST_CONNECTOR_DELIVERY_SKILL: &str =
    include_str!("../../assets/skills/cognia-host-connector-delivery/SKILL.md");
/// The largest body `/internal/_rpc` admits. Mirrors
/// `INTERNAL_BODY_LIMIT_BYTES` in `crates/cognia-companion/src/server.rs`,
/// which both body-limit layers on the internal router apply. That crate is
/// the axum server itself, too heavy to link for one constant, so a test
/// pins the two equal.
const MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest any single HTTP exchange may take; a call's `--timeout-seconds`
/// budget shortens it further.
const REQUEST_TIMEOUT_CAP: Duration = Duration::from_secs(30);
/// Budget for the commands without `--timeout-seconds` (`doctor`, `events`)
/// when they issue a token or send their one RPC.
const UNTIMED_COMMAND_BUDGET: Duration = Duration::from_secs(30);
const EVENT_READ_TIMEOUT: Duration = Duration::from_secs(40);

#[derive(Debug)]
pub(crate) struct HostExit {
    pub(crate) code: i32,
}

impl fmt::Display for HostExit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "host command failed with exit code {}", self.code)
    }
}

impl std::error::Error for HostExit {}

#[derive(Debug, Clone)]
pub(crate) struct HostConfig {
    pub(crate) server_url: String,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) ca_cert: Option<PathBuf>,
    pub(crate) server_bin: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostCatalog {
    schema_version: u32,
    catalog_hash: String,
    categories: Vec<HostCatalogCategory>,
    resources: Vec<HostCatalogResource>,
    commands: Vec<HostCatalogCommand>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCatalogCategory {
    id: String,
    title: String,
    description: String,
    skill: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCatalogResource {
    id: String,
    title: String,
    category: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCatalogCommand {
    name: String,
    category: String,
    resource: String,
    target: String,
    operation: String,
    capability: String,
    risk: String,
    approval: String,
    idempotency: String,
    summary: String,
    description: String,
    input_schema_source: String,
    input_schema: Value,
    output_schema_source: Option<String>,
    output_schema: Option<Value>,
    output_typed: bool,
}

#[derive(Debug)]
struct ResolvedConfig {
    base_url: Url,
    data_dir: PathBuf,
    ca_cert: PathBuf,
    server_bin: Option<PathBuf>,
}

#[derive(Debug)]
pub(crate) struct HostFailure {
    error_type: &'static str,
    code: String,
    message: String,
    retryable: bool,
    http_status: Option<u16>,
    details: Value,
    exit_code: i32,
}

impl HostFailure {
    fn new(error_type: &'static str, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            error_type,
            code: code.into(),
            message: message.into(),
            retryable: false,
            http_status: None,
            details: json!({}),
            exit_code: 1,
        }
    }

    fn validation(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new("validation", code, message).with_exit(2)
    }

    fn configuration(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new("configuration", code, message).with_exit(2)
    }

    fn authentication(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new("authentication", code, message).with_exit(3)
    }

    fn transport(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new("transport", code, message)
            .with_exit(5)
            .retryable()
    }

    fn with_exit(mut self, exit_code: i32) -> Self {
        self.exit_code = exit_code;
        self
    }

    fn with_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    fn with_details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }

    fn retryable(mut self) -> Self {
        self.retryable = true;
        self
    }

    /// One-line `code: message` form for reports that embed a failure as a
    /// plain string (the `cognia status` overview).
    pub(crate) fn describe(&self) -> String {
        format!("{}: {}", self.code, self.message)
    }
}

#[derive(Debug)]
struct HttpOutcome {
    status: u16,
    body: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputValidation {
    status: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    violations: Vec<String>,
}

pub(crate) fn run(command: HostCommand, config: HostConfig, ui: &mut RuntimeUi) -> Result<()> {
    let catalog = load_catalog().map_err(|failure| emit_failure("catalog", None, failure))?;
    match command {
        HostCommand::Categories { format, query } => {
            run_categories(&catalog, format, query.as_deref())
                .map_err(|failure| emit_failure("categories", None, failure))
        }
        HostCommand::Resources {
            category,
            format,
            query,
        } => run_resources(&catalog, category.as_deref(), format, query.as_deref())
            .map_err(|failure| emit_failure("resources", None, failure)),
        HostCommand::Commands {
            search,
            target,
            operation,
            risk,
            approval,
            capability,
            category,
            resource,
            format,
            query,
        } => run_commands(
            &catalog,
            search.as_deref(),
            target.as_deref(),
            operation.as_deref(),
            risk.as_deref(),
            approval.as_deref(),
            capability.as_deref(),
            category.as_deref(),
            resource.as_deref(),
            format,
            query.as_deref(),
        )
        .map_err(|failure| emit_failure("commands", None, failure)),
        HostCommand::Schema {
            rpc_command,
            format,
            query,
        } => run_schema(&catalog, &rpc_command, format, query.as_deref())
            .map_err(|failure| emit_failure("schema", Some(&rpc_command), failure)),
        HostCommand::Call {
            rpc_command,
            data,
            fields,
            fields_json,
            idempotency_key,
            dry_run,
            no_wait,
            paginate,
            strict_output,
            timeout_seconds,
            format,
            query,
        } => {
            let result = run_call(
                &catalog,
                &config,
                &rpc_command,
                data.as_deref(),
                &fields,
                &fields_json,
                idempotency_key.as_deref(),
                dry_run,
                no_wait,
                paginate,
                strict_output,
                timeout_seconds,
                format,
                query.as_deref(),
                ui,
            );
            result.map_err(|failure| emit_failure("call", Some(&rpc_command), failure))
        }
        HostCommand::Operation {
            operation_id,
            rpc_command,
            wait,
            strict_output,
            timeout_seconds,
            format,
            query,
        } => run_operation(
            &catalog,
            &config,
            &operation_id,
            rpc_command.as_deref(),
            wait,
            strict_output,
            timeout_seconds,
            format,
            query.as_deref(),
        )
        .map_err(|failure| emit_failure("operation", rpc_command.as_deref(), failure)),
        HostCommand::Doctor {
            offline,
            format,
            query,
        } => run_doctor(&catalog, &config, offline, format, query.as_deref())
            .map_err(|failure| emit_failure("doctor", None, failure)),
        HostCommand::Events {
            since,
            events,
            max_events,
            query,
        } => run_events(&config, since, &events, max_events, query.as_deref())
            .map_err(|failure| emit_failure("events", None, failure)),
        HostCommand::Skills { command } => {
            let action = if matches!(&command, HostSkillsCommand::Install { .. }) {
                "skills_install"
            } else {
                "skills"
            };
            run_skills(command).map_err(|failure| emit_failure(action, None, failure))
        }
    }
}

fn emit_failure(action: &str, rpc_command: Option<&str>, failure: HostFailure) -> anyhow::Error {
    let mut envelope = json!({
        "schemaVersion": 1,
        "ok": false,
        "action": action,
        "error": {
            "type": failure.error_type,
            "code": failure.code,
            "message": failure.message,
            "retryable": failure.retryable,
            "httpStatus": failure.http_status,
            "details": failure.details,
        }
    });
    if let Some(command) = rpc_command {
        envelope["rpcCommand"] = Value::String(command.to_string());
    }
    eprintln!(
        "{}",
        serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| envelope.to_string())
    );
    HostExit {
        code: failure.exit_code,
    }
    .into()
}

pub(crate) fn load_catalog() -> std::result::Result<HostCatalog, HostFailure> {
    parse_catalog(CATALOG_BYTES)
}

fn parse_catalog(bytes: &[u8]) -> std::result::Result<HostCatalog, HostFailure> {
    let catalog: HostCatalog = serde_json::from_slice(bytes).map_err(|error| {
        HostFailure::configuration(
            "invalid_embedded_catalog",
            format!("embedded Headless command catalog is invalid: {error}"),
        )
    })?;
    // The catalog must be the one rendered from the companion contract this
    // binary was built against: the generated table is the only authority
    // for its version and hash, so the CLI keeps no copy of either.
    if catalog.schema_version != CONTRACT_VERSION
        || catalog.catalog_hash != CATALOG_HASH
        || catalog.categories.is_empty()
        || catalog.resources.is_empty()
    {
        return Err(HostFailure::configuration(
            "unsupported_catalog",
            "embedded Headless command catalog does not match the companion contract this CLI was built against",
        )
        .with_details(json!({
            "catalogSchemaVersion": catalog.schema_version,
            "contractVersion": CONTRACT_VERSION,
            "catalogHash": catalog.catalog_hash,
            "contractCatalogHash": CATALOG_HASH,
        })));
    }
    Ok(catalog)
}

fn run_categories(
    catalog: &HostCatalog,
    format: HostListFormat,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    reject_query_unless_json(query, matches!(format, HostListFormat::Json))?;
    let categories: Vec<Value> = catalog
        .categories
        .iter()
        .map(|category| {
            let commands: Vec<_> = catalog
                .commands
                .iter()
                .filter(|command| command.category == category.id)
                .collect();
            let count = |field: fn(&HostCatalogCommand) -> &str, value: &str| {
                commands
                    .iter()
                    .filter(|command| field(command) == value)
                    .count()
            };
            json!({
                "id": category.id,
                "title": category.title,
                "description": category.description,
                "skill": category.skill,
                "commandCount": commands.len(),
                "operationCounts": {
                    "read": count(|command| &command.operation, "read"),
                    "write": count(|command| &command.operation, "write"),
                    "sideEffect": count(|command| &command.operation, "side-effect"),
                },
                "riskCounts": {
                    "low": count(|command| &command.risk, "low"),
                    "high": count(|command| &command.risk, "high"),
                    "critical": count(|command| &command.risk, "critical"),
                },
            })
        })
        .collect();
    match format {
        HostListFormat::Json => print_projected(
            &json!({
                "schemaVersion": 1,
                "ok": true,
                "action": "categories",
                "catalogHash": catalog.catalog_hash,
                "count": categories.len(),
                "categories": categories,
            }),
            query,
        ),
        HostListFormat::Table if quiet() => Ok(()),
        HostListFormat::Table => {
            let mut table = Table::new();
            table.load_style(UTF8_FULL).set_header([
                "CATEGORY", "COMMANDS", "READ", "WRITE", "HIGH", "CRITICAL", "SKILL",
            ]);
            for category in categories {
                table.add_row([
                    category["id"].as_str().unwrap_or(""),
                    &category["commandCount"].to_string(),
                    &category["operationCounts"]["read"].to_string(),
                    &category["operationCounts"]["write"].to_string(),
                    &category["riskCounts"]["high"].to_string(),
                    &category["riskCounts"]["critical"].to_string(),
                    category["skill"].as_str().unwrap_or(""),
                ]);
            }
            println!("{table}");
            Ok(())
        }
    }
}

fn validate_category(catalog: &HostCatalog, category: Option<&str>) -> Result<(), HostFailure> {
    if category.is_some_and(|value| !catalog.categories.iter().any(|item| item.id == value)) {
        return Err(HostFailure::validation(
            "invalid_filter",
            format!(
                "invalid --category; expected one of {}",
                catalog
                    .categories
                    .iter()
                    .map(|item| item.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    Ok(())
}

fn run_resources(
    catalog: &HostCatalog,
    category: Option<&str>,
    format: HostListFormat,
    query: Option<&str>,
) -> Result<(), HostFailure> {
    reject_query_unless_json(query, matches!(format, HostListFormat::Json))?;
    validate_category(catalog, category)?;
    let resources: Vec<Value> = catalog
        .resources
        .iter()
        .filter(|resource| category.is_none_or(|value| resource.category == value))
        .map(|resource| {
            let commands: Vec<_> = catalog
                .commands
                .iter()
                .filter(|command| command.resource == resource.id)
                .collect();
            json!({
                "id": resource.id,
                "title": resource.title,
                "category": resource.category,
                "commandCount": commands.len(),
                "highRiskCount": commands.iter().filter(|command| command.risk == "high").count(),
                "criticalRiskCount": commands.iter().filter(|command| command.risk == "critical").count(),
                "sampleCommands": commands.iter().take(5).map(|command| command.name.as_str()).collect::<Vec<_>>(),
            })
        })
        .collect();
    match format {
        HostListFormat::Json => print_projected(
            &json!({
                "schemaVersion": 1,
                "ok": true,
                "action": "resources",
                "catalogHash": catalog.catalog_hash,
                "count": resources.len(),
                "resources": resources,
            }),
            query,
        ),
        HostListFormat::Table if quiet() => Ok(()),
        HostListFormat::Table => {
            let mut table = Table::new();
            table.load_style(UTF8_FULL).set_header([
                "RESOURCE", "CATEGORY", "COMMANDS", "HIGH", "CRITICAL", "EXAMPLES",
            ]);
            for resource in resources {
                let samples = resource["sampleCommands"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ");
                table.add_row([
                    resource["id"].as_str().unwrap_or(""),
                    resource["category"].as_str().unwrap_or(""),
                    &resource["commandCount"].to_string(),
                    &resource["highRiskCount"].to_string(),
                    &resource["criticalRiskCount"].to_string(),
                    &samples,
                ]);
            }
            println!("{table}");
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_commands(
    catalog: &HostCatalog,
    search: Option<&str>,
    target: Option<&str>,
    operation: Option<&str>,
    risk: Option<&str>,
    approval: Option<&str>,
    capability: Option<&str>,
    category: Option<&str>,
    resource: Option<&str>,
    format: HostListFormat,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    reject_query_unless_json(query, matches!(format, HostListFormat::Json))?;
    validate_filter(
        target,
        &["execution", "host-admin", "service", "client"],
        "target",
    )?;
    validate_category(catalog, category)?;
    if resource.is_some_and(|value| !catalog.resources.iter().any(|item| item.id == value)) {
        return Err(HostFailure::validation(
            "invalid_filter",
            format!(
                "invalid --resource; expected one of {}",
                catalog
                    .resources
                    .iter()
                    .map(|item| item.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    validate_filter(operation, &["read", "write", "side-effect"], "operation")?;
    validate_filter(risk, &["low", "high", "critical"], "risk")?;
    validate_filter(
        approval,
        &["none", "interactive", "signed-policy"],
        "approval",
    )?;
    let search = search.map(str::to_lowercase);
    let commands: Vec<&HostCatalogCommand> = catalog
        .commands
        .iter()
        .filter(|command| {
            search.as_ref().is_none_or(|needle| {
                command.name.to_lowercase().contains(needle)
                    || command.capability.to_lowercase().contains(needle)
                    || command.summary.to_lowercase().contains(needle)
            }) && target.is_none_or(|value| command.target == value)
                && operation.is_none_or(|value| command.operation == value)
                && risk.is_none_or(|value| command.risk == value)
                && approval.is_none_or(|value| command.approval == value)
                && capability.is_none_or(|value| command.capability == value)
                && category.is_none_or(|value| command.category == value)
                && resource.is_none_or(|value| command.resource == value)
        })
        .collect();

    match format {
        HostListFormat::Json => print_projected(
            &json!({
                "schemaVersion": 1,
                "ok": true,
                "action": "commands",
                "catalogHash": catalog.catalog_hash,
                "count": commands.len(),
                "commands": commands,
            }),
            query,
        ),
        HostListFormat::Table if quiet() => Ok(()),
        HostListFormat::Table => {
            let mut table = Table::new();
            table.load_style(UTF8_FULL).set_header([
                "COMMAND",
                "CATEGORY",
                "RESOURCE",
                "TARGET",
                "OPERATION",
                "RISK",
                "APPROVAL",
                "CAPABILITY",
            ]);
            for command in commands {
                table.add_row([
                    &command.name,
                    &command.category,
                    &command.resource,
                    &command.target,
                    &command.operation,
                    &command.risk,
                    &command.approval,
                    &command.capability,
                ]);
            }
            println!("{table}");
            Ok(())
        }
    }
}

fn validate_filter(
    value: Option<&str>,
    allowed: &[&str],
    name: &str,
) -> std::result::Result<(), HostFailure> {
    if value.is_some_and(|value| !allowed.contains(&value)) {
        return Err(HostFailure::validation(
            "invalid_filter",
            format!("invalid --{name}; expected one of {}", allowed.join(", ")),
        ));
    }
    Ok(())
}

fn find_command<'a>(
    catalog: &'a HostCatalog,
    name: &str,
) -> std::result::Result<&'a HostCatalogCommand, HostFailure> {
    catalog
        .commands
        .iter()
        .find(|command| command.name == name)
        .ok_or_else(|| {
            let mut suggestions: Vec<&str> = catalog
                .commands
                .iter()
                .filter(|command| command.name.contains(name) || name.contains(&command.name))
                .take(5)
                .map(|command| command.name.as_str())
                .collect();
            if suggestions.len() < 5 {
                // Fill remaining slots with the closest names by edit
                // distance so a transposition or one-off typo still
                // surfaces a useful "did you mean".
                let mut scored: Vec<(usize, &str)> = catalog
                    .commands
                    .iter()
                    .filter(|command| !suggestions.contains(&command.name.as_str()))
                    .map(|command| (edit_distance(name, &command.name), command.name.as_str()))
                    .filter(|(distance, _)| *distance <= suggestion_threshold(name))
                    .collect();
                scored.sort();
                suggestions.extend(
                    scored
                        .into_iter()
                        .take(5 - suggestions.len())
                        .map(|(_, command_name)| command_name),
                );
            }
            HostFailure::validation(
                "unknown_command",
                format!("Headless RPC command `{name}` is not in the embedded catalog"),
            )
            .with_details(json!({ "suggestions": suggestions }))
        })
}

/// How far a candidate may drift from the typed name and still count as a
/// "did you mean" — scales with name length so short names stay strict.
fn suggestion_threshold(name: &str) -> usize {
    (name.len() / 3).max(2)
}

/// Classic Levenshtein distance over bytes. Command names are ASCII
/// snake_case, so byte-level distance is sufficient.
fn edit_distance(a: &str, b: &str) -> usize {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0; b.len() + 1];
    for (i, &ca) in a.iter().enumerate() {
        current[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            current[j + 1] = (previous[j] + usize::from(ca != cb))
                .min(previous[j + 1] + 1)
                .min(current[j] + 1);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

fn run_schema(
    catalog: &HostCatalog,
    name: &str,
    format: HostSchemaFormat,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    reject_query_unless_json(query, matches!(format, HostSchemaFormat::Json))?;
    let command = find_command(catalog, name)?;
    match format {
        HostSchemaFormat::Json => print_projected(
            &json!({
                "schemaVersion": 1,
                "ok": true,
                "action": "schema",
                "rpcCommand": name,
                "inputSchema": command.input_schema,
                "inputSchemaSource": command.input_schema_source,
                "outputSchema": command.output_schema,
                "outputSchemaSource": command.output_schema_source,
                "outputTyped": command.output_typed,
                "meta": {
                    "category": command.category,
                    "resource": command.resource,
                    "target": command.target,
                    "operation": command.operation,
                    "capability": command.capability,
                    "risk": command.risk,
                    "approval": command.approval,
                    "idempotency": command.idempotency,
                }
            }),
            query,
        ),
        HostSchemaFormat::Human if quiet() => Ok(()),
        HostSchemaFormat::Human => {
            println!("{}", command.name);
            println!("  {}", command.description);
            println!("  category: {}", command.category);
            println!("  resource: {}", command.resource);
            println!("  target: {}", command.target);
            println!("  operation: {}", command.operation);
            println!("  risk: {} ({})", command.risk, command.approval);
            println!("  capability: {}", command.capability);
            println!("  idempotency: {}", command.idempotency);
            println!(
                "  output contract: {}",
                command.output_schema_source.as_deref().unwrap_or("untyped")
            );
            println!(
                "  output: {}",
                if command.output_typed {
                    "typed JSON (outputTyped=true)"
                } else {
                    "opaque JSON (outputTyped=false)"
                }
            );
            println!(
                "\n{}",
                serde_json::to_string_pretty(&command.input_schema).map_err(|error| {
                    HostFailure::new("server", "serialize_schema", error.to_string())
                })?
            );
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_call(
    catalog: &HostCatalog,
    config: &HostConfig,
    name: &str,
    data: Option<&str>,
    fields: &[String],
    fields_json: &[String],
    explicit_idempotency_key: Option<&str>,
    dry_run: bool,
    no_wait: bool,
    paginate: bool,
    strict_output: bool,
    timeout_seconds: u64,
    format: HostCallFormat,
    query: Option<&str>,
    ui: &mut RuntimeUi,
) -> std::result::Result<(), HostFailure> {
    let command = find_command(catalog, name)?;
    // Everything that can be checked offline is checked here, before the dry
    // run, the confirmation prompt, the token and the first byte on the wire.
    // A flag refused after the RPC ran reports a failure for a call whose
    // effect already happened.
    validate_query(query)?;
    let pagination = if paginate {
        Some(require_pagination_plan(command)?)
    } else {
        None
    };
    let (body, body_bytes) = build_request_body(data, fields, fields_json)?;
    validate_body(command, &body)?;
    let idempotency_key = resolve_idempotency_key(command, explicit_idempotency_key)?;
    let retry = RetryPolicy::for_command(command);

    if dry_run {
        let body_hash = hex::encode(Sha256::digest(&body_bytes));
        return print_projected(
            &json!({
                "schemaVersion": 1,
                "ok": true,
                "action": "call",
                "rpcCommand": name,
                "state": "dry-run",
                "request": {
                    "method": "POST",
                    "path": format!("/internal/_rpc/{name}"),
                    "bodyBytes": body_bytes.len(),
                    "bodySha256": body_hash,
                    "bodyShape": redact_values(&body),
                },
                "meta": {
                    "category": command.category,
                    "resource": command.resource,
                    "risk": command.risk,
                    "approval": command.approval,
                    "confirmationRequired": command.risk != "low",
                    "idempotency": command.idempotency,
                    "idempotencyKeyGenerated": command.idempotency == "required" && explicit_idempotency_key.is_none(),
                    "outputTyped": command.output_typed,
                }
            }),
            query,
        );
    }

    require_confirmation(command, ui)?;
    // `--timeout-seconds` bounds the whole call from here, once the user has
    // answered: token issuance, every HTTP exchange, retry backoff, operation
    // polling and pagination all draw on this one deadline.
    let deadline = call_deadline(timeout_seconds);
    let resolved = resolve_config(config)?;
    let agent = build_agent(&resolved)?;
    let token = resolve_service_token(&resolved, deadline)?;
    let mut delay = Duration::from_millis(250);
    // Set by the 202 that accepted the call; from then on the call is only
    // ever followed through the operation route, never re-sent.
    let mut last_operation_id: Option<String> = None;

    loop {
        let outcome = if let Some(operation_id) = last_operation_id.as_deref() {
            poll_operation_with_retry(&agent, &resolved, &token, operation_id, deadline).map_err(
                |failure| operation_poll_failure(failure, operation_id, idempotency_key.as_deref()),
            )?
        } else {
            post_rpc_with_retry(
                &agent,
                &resolved,
                &token,
                name,
                &body_bytes,
                idempotency_key.as_deref(),
                retry,
                deadline,
            )
            .map_err(|failure| with_idempotency_key(failure, idempotency_key.as_deref()))?
        };
        if outcome.status == 202 {
            if last_operation_id.is_none() {
                // The Host answers 202 with the ADR-0175 Operation document
                // (`crates/cognia-companion-security/src/operations.rs`); its
                // `id` is the only way to follow the call without sending it
                // again.
                let operation_id = outcome
                    .body
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        HostFailure::new(
                            "server",
                            "missing_operation_id",
                            "the Headless server accepted the call without the Operation document's `id`",
                        )
                        .with_status(202)
                        .with_exit(6)
                    })?;
                last_operation_id = Some(operation_id.to_owned());
            }
            if no_wait {
                let document = call_success_document(
                    "call",
                    Some(name),
                    Some(command),
                    "accepted",
                    outcome.body,
                    idempotency_key.as_deref(),
                    last_operation_id.as_deref(),
                    None,
                    None,
                    format,
                );
                return print_call_output(
                    &document,
                    query,
                    "accepted",
                    last_operation_id.as_deref(),
                    idempotency_key.as_deref(),
                );
            }
            if Instant::now() >= deadline {
                return Err(operation_timeout(
                    last_operation_id.as_deref(),
                    idempotency_key.as_deref(),
                ));
            }
            sleep_within(delay, deadline);
            delay = (delay * 2).min(Duration::from_secs(2));
            continue;
        }
        let output_validation = validate_completed_output(command, &outcome.body, strict_output)?;
        if output_validation.status == "invalid" {
            eprintln!(
                "warning: Headless command `{name}` returned data that violates its output contract: {}",
                output_validation.violations.join("; ")
            );
        }
        let mut body_out = outcome.body;
        let mut pages = None;
        if let Some(plan) = &pagination {
            let mut count = 1_u64;
            let mut last_sent: Option<String> = None;
            loop {
                let next = body_out
                    .get(plan.continuation_field)
                    .and_then(Value::as_str)
                    .filter(|token| !token.is_empty())
                    .map(str::to_owned);
                let Some(next) = next else { break };
                if last_sent.as_deref() == Some(next.as_str()) {
                    return Err(HostFailure::new(
                        "server",
                        "pagination_stalled",
                        "the Headless server returned the same page token twice",
                    )
                    .with_exit(6)
                    .with_details(json!({ "token": next, "pagesFetched": count })));
                }
                if Instant::now() >= deadline {
                    return Err(pagination_timeout(count));
                }
                let mut page_body = body.clone();
                page_body[plan.request_field] = json!(next);
                let page_bytes = encode_request_body(&page_body)?;
                last_sent = Some(next);
                let page = post_rpc_with_retry(
                    &agent,
                    &resolved,
                    &token,
                    name,
                    &page_bytes,
                    idempotency_key.as_deref(),
                    retry,
                    deadline,
                )
                .map_err(|failure| {
                    if failure.code == "call_timeout" {
                        pagination_timeout(count)
                    } else {
                        with_idempotency_key(failure, idempotency_key.as_deref())
                    }
                })?;
                if page.status == 202 {
                    return Err(HostFailure::new(
                        "server",
                        "pagination_unexpected_operation",
                        "a page fetch returned a durable operation instead of data",
                    )
                    .with_exit(6));
                }
                let page_validation =
                    validate_completed_output(command, &page.body, strict_output)?;
                if page_validation.status == "invalid" {
                    eprintln!(
                        "warning: Headless command `{name}` page {} violates its output contract: {}",
                        count + 1,
                        page_validation.violations.join("; ")
                    );
                }
                merge_page(&mut body_out, &page.body, plan)?;
                count += 1;
            }
            pages = Some(count);
        }
        let document = call_success_document(
            "call",
            Some(name),
            Some(command),
            "completed",
            body_out,
            idempotency_key.as_deref(),
            last_operation_id.as_deref(),
            Some(&output_validation),
            pages,
            format,
        );
        return print_call_output(
            &document,
            query,
            "completed",
            last_operation_id.as_deref(),
            idempotency_key.as_deref(),
        );
    }
}

/// Read a durable operation by id once, or with `wait` until it is terminal,
/// and print it in the `call` envelope: `accepted` while it still runs,
/// `completed` with its result once it succeeded. The operation route does
/// not name the command, so `rpc_command` (optional) fills `meta` and selects
/// the output contract the result is checked against.
#[allow(clippy::too_many_arguments)]
fn run_operation(
    catalog: &HostCatalog,
    config: &HostConfig,
    operation_id: &str,
    rpc_command: Option<&str>,
    wait: bool,
    strict_output: bool,
    timeout_seconds: u64,
    format: HostCallFormat,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    validate_operation_id(operation_id)?;
    let command = rpc_command
        .map(|name| find_command(catalog, name))
        .transpose()?;
    if strict_output && command.is_none() {
        return Err(HostFailure::validation(
            "strict_output_requires_command",
            "--strict-output needs --rpc-command to know which output contract applies",
        ));
    }
    validate_query(query)?;
    let deadline = call_deadline(timeout_seconds);
    let resolved = resolve_config(config)?;
    let agent = build_agent(&resolved)?;
    let token = resolve_service_token(&resolved, deadline)?;
    let (state, document) = follow_operation(
        &agent,
        &resolved,
        &token,
        operation_id,
        command,
        wait,
        strict_output,
        deadline,
        format,
    )?;
    print_call_output(&document, query, state, Some(operation_id), None)
}

/// The network half of `host operation`: returns the state and the document
/// to print (before `--query`).
#[allow(clippy::too_many_arguments)]
fn follow_operation(
    agent: &ureq::Agent,
    resolved: &ResolvedConfig,
    token: &str,
    operation_id: &str,
    command: Option<&HostCatalogCommand>,
    wait: bool,
    strict_output: bool,
    deadline: Instant,
    format: HostCallFormat,
) -> std::result::Result<(&'static str, Value), HostFailure> {
    let mut delay = Duration::from_millis(250);
    loop {
        let outcome = poll_operation_with_retry(agent, resolved, token, operation_id, deadline)
            .map_err(|failure| operation_poll_failure(failure, operation_id, None))?;
        if outcome.status == 202 {
            if !wait {
                let document = call_success_document(
                    "operation",
                    command.map(|command| command.name.as_str()),
                    command,
                    "accepted",
                    outcome.body,
                    None,
                    Some(operation_id),
                    None,
                    None,
                    format,
                );
                return Ok(("accepted", document));
            }
            if Instant::now() >= deadline {
                return Err(operation_timeout(Some(operation_id), None));
            }
            sleep_within(delay, deadline);
            delay = (delay * 2).min(Duration::from_secs(2));
            continue;
        }
        let output_validation = command
            .map(|command| validate_completed_output(command, &outcome.body, strict_output))
            .transpose()?;
        if let Some(validation) = output_validation
            .as_ref()
            .filter(|validation| validation.status == "invalid")
        {
            eprintln!(
                "warning: operation {operation_id} returned data that violates the `{}` output contract: {}",
                command.map(|command| command.name.as_str()).unwrap_or_default(),
                validation.violations.join("; ")
            );
        }
        let document = call_success_document(
            "operation",
            command.map(|command| command.name.as_str()),
            command,
            "completed",
            outcome.body,
            None,
            Some(operation_id),
            output_validation.as_ref(),
            None,
            format,
        );
        return Ok(("completed", document));
    }
}

/// A caller-supplied operation id is local input: refuse a non-UUID before
/// any token or network work, with the usage exit code.
fn validate_operation_id(operation_id: &str) -> std::result::Result<(), HostFailure> {
    Uuid::parse_str(operation_id).map(|_| ()).map_err(|_| {
        HostFailure::validation(
            "invalid_operation_id",
            "the operation id must be the UUID a call reported as `meta.operationId`",
        )
    })
}

/// Check a `--query` expression's syntax before anything runs, so a typo
/// never surfaces only after the RPC already took effect.
fn validate_query(query: Option<&str>) -> std::result::Result<(), HostFailure> {
    match query {
        Some(expression) => crate::shared::json_path::validate(expression)
            .map_err(|message| HostFailure::validation("invalid_query", message)),
        None => Ok(()),
    }
}

fn require_pagination_plan(
    command: &HostCatalogCommand,
) -> std::result::Result<PaginationPlan, HostFailure> {
    pagination_plan(command)?.ok_or_else(|| {
        HostFailure::validation(
            "pagination_unsupported",
            format!(
                "Headless command `{name}` does not declare a followable page token \
                 (pageToken→nextPageToken or cursor→nextCursor); drop --paginate or \
                 page through it manually",
                name = command.name
            ),
        )
    })
}

fn operation_timeout(operation_id: Option<&str>, idempotency_key: Option<&str>) -> HostFailure {
    HostFailure::new(
        "timeout",
        "operation_timeout",
        "the durable operation is still running after the requested timeout",
    )
    .with_exit(5)
    .retryable()
    .with_details(json!({
        "operationId": operation_id,
        "idempotencyKey": idempotency_key,
    }))
}

fn pagination_timeout(pages_fetched: u64) -> HostFailure {
    HostFailure::new(
        "timeout",
        "pagination_timeout",
        "pagination did not finish within --timeout-seconds",
    )
    .with_exit(5)
    .retryable()
    .with_details(json!({ "pagesFetched": pages_fetched }))
}

/// A poll that ran out of budget means the operation is still running as far
/// as the CLI knows: report it in the `operation_timeout` shape so the
/// caller can resume it by id.
fn operation_poll_failure(
    failure: HostFailure,
    operation_id: &str,
    idempotency_key: Option<&str>,
) -> HostFailure {
    if failure.code == "call_timeout" {
        operation_timeout(Some(operation_id), idempotency_key)
    } else {
        failure
    }
}

/// Attach the idempotency key a transport failure or timeout needs to be
/// resumed: an auto-generated key is otherwise never shown to the caller.
fn with_idempotency_key(mut failure: HostFailure, idempotency_key: Option<&str>) -> HostFailure {
    if let (Some(key), Some(details)) = (idempotency_key, failure.details.as_object_mut()) {
        if matches!(failure.error_type, "transport" | "timeout") {
            details.insert("idempotencyKey".into(), json!(key));
        }
    }
    failure
}

/// `--timeout-seconds` from now; an absurdly large value saturates instead
/// of overflowing `Instant`.
fn call_deadline(timeout_seconds: u64) -> Instant {
    let now = Instant::now();
    now.checked_add(Duration::from_secs(timeout_seconds))
        .unwrap_or_else(|| now + Duration::from_secs(u64::from(u32::MAX)))
}

fn sleep_within(delay: Duration, deadline: Instant) {
    thread::sleep(delay.min(deadline.saturating_duration_since(Instant::now())));
}

/// The timeout for the next HTTP exchange: the fixed cap, shortened to what
/// is left of the call's budget. `None` once the budget is spent.
fn exchange_timeout(deadline: Instant) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    (!remaining.is_zero()).then(|| remaining.min(REQUEST_TIMEOUT_CAP))
}

fn call_timeout(phase: &str, request_may_have_been_sent: bool) -> HostFailure {
    HostFailure::new(
        "timeout",
        "call_timeout",
        format!("--timeout-seconds elapsed while {phase}"),
    )
    .with_exit(5)
    .retryable()
    .with_details(json!({
        "phase": phase,
        "requestMayHaveBeenSent": request_may_have_been_sent,
    }))
}

/// Pagination conventions detectable from a command's declared schemas:
/// the request field carrying the page token, the response field
/// continuing the traversal, and the array property merged across pages.
#[derive(Debug)]
struct PaginationPlan {
    request_field: &'static str,
    continuation_field: &'static str,
    list_field: String,
}

/// Request field and the result field it follows, in the order they are tried.
const PAGE_CONVENTIONS: [(&str, &str); 2] =
    [("pageToken", "nextPageToken"), ("cursor", "nextCursor")];

/// Follow a schema's `#/$defs/<name>` reference within its own document.
fn resolve_local<'a>(schema: &'a Value, root: &'a Value) -> &'a Value {
    let mut current = schema;
    for _ in 0..16 {
        let Some(reference) = current.get("$ref").and_then(Value::as_str) else {
            return current;
        };
        let definition = reference
            .strip_prefix("#/$defs/")
            .and_then(|name| root.get("$defs")?.get(name));
        match definition {
            Some(definition) => current = definition,
            None => break,
        }
    }
    &Value::Null
}

/// The result's alternative shapes: a page, and what a refusal answers instead.
fn result_shapes<'a>(
    schema: &'a Value,
    root: &'a Value,
) -> Vec<&'a serde_json::Map<String, Value>> {
    let resolved = resolve_local(schema, root);
    let branches = resolved
        .get("oneOf")
        .or_else(|| resolved.get("anyOf"))
        .and_then(Value::as_array);
    match branches {
        Some(branches) => branches
            .iter()
            .flat_map(|branch| result_shapes(branch, root))
            .collect(),
        None => resolved
            .get("properties")
            .and_then(Value::as_object)
            .into_iter()
            .collect(),
    }
}

/// Inspect the command's input/output schemas for a supported
/// `pageToken`→`nextPageToken` or `cursor`→`nextCursor` pair. Returns
/// `None` when the pair is absent or the output schema is unknown; errors
/// only when the pair exists but the list field cannot be determined.
///
/// The same rule as `paginationPlan` in `cli/src/api/paging.ts`, which also
/// gates the contract: a command the TypeScript CLI pages, this one pages.
fn pagination_plan(
    command: &HostCatalogCommand,
) -> std::result::Result<Option<PaginationPlan>, HostFailure> {
    let Some(output) = &command.output_schema else {
        return Ok(None);
    };
    let input = resolve_local(&command.input_schema, &command.input_schema).get("properties");
    let shapes = result_shapes(output, output);
    let mut ambiguous = None;
    for (request_field, continuation_field) in PAGE_CONVENTIONS {
        if input.is_none_or(|fields| fields.get(request_field).is_none()) {
            continue;
        }
        let mut pages = shapes
            .iter()
            .filter(|shape| shape.contains_key(continuation_field));
        let (Some(page), None) = (pages.next(), pages.next()) else {
            continue;
        };
        let arrays: Vec<&str> = page
            .iter()
            .filter(|(_, schema)| {
                resolve_local(schema, output)
                    .get("type")
                    .and_then(Value::as_str)
                    == Some("array")
            })
            .map(|(key, _)| key.as_str())
            .collect();
        let list_field = match arrays.as_slice() {
            arrays if arrays.contains(&"items") => "items",
            [only] => only,
            _ => {
                ambiguous.get_or_insert(arrays);
                continue;
            }
        };
        return Ok(Some(PaginationPlan {
            request_field,
            continuation_field,
            list_field: list_field.to_string(),
        }));
    }
    match ambiguous {
        None => Ok(None),
        Some(arrays) => Err(HostFailure::validation(
            "pagination_ambiguous_list",
            format!(
                "Headless command `{name}` paginates but its list field is ambiguous; \
                 array fields: {}",
                if arrays.is_empty() {
                    "none declared".to_string()
                } else {
                    arrays.join(", ")
                },
                name = command.name
            ),
        )),
    }
}

/// Merge one page into the accumulated result: the list field's array is
/// concatenated; every other field takes the latest page's value (so
/// `total`/`hasMore` reflect the final page and repeated metadata does not
/// duplicate).
fn merge_page(
    accumulator: &mut Value,
    page: &Value,
    plan: &PaginationPlan,
) -> std::result::Result<(), HostFailure> {
    let (Some(acc), Some(page)) = (accumulator.as_object_mut(), page.as_object()) else {
        return Err(HostFailure::new(
            "server",
            "pagination_non_object_page",
            "a paginated Headless response was not a JSON object",
        )
        .with_exit(6));
    };
    for (key, value) in page {
        if *key == plan.list_field {
            if let (Some(dst), Some(src)) = (
                acc.get_mut(key).and_then(Value::as_array_mut),
                value.as_array(),
            ) {
                dst.extend(src.iter().cloned());
                continue;
            }
        }
        acc.insert(key.clone(), value.clone());
    }
    Ok(())
}

/// Assemble the request body for `host call`: `--data` (literal / stdin /
/// `@file`) or `-f` string fields + `-F` JSON-typed fields merged onto an
/// empty object. Clap already rejects mixing `--data` with field flags.
/// Returns the parsed body plus the canonical bytes used for hashing and
/// the request-size check.
fn build_request_body(
    data: Option<&str>,
    fields: &[String],
    fields_json: &[String],
) -> std::result::Result<(Value, Vec<u8>), HostFailure> {
    let body_bytes = read_data(data)?;
    let mut body: Value = serde_json::from_slice(&body_bytes).map_err(|error| {
        HostFailure::validation(
            "invalid_json",
            format!("request body is not valid UTF-8 JSON: {error}"),
        )
    })?;
    if fields.is_empty() && fields_json.is_empty() {
        return Ok((body, body_bytes));
    }
    let map = body.as_object_mut().ok_or_else(|| {
        HostFailure::validation(
            "fields_require_object_body",
            "-f/--field and -F/--field-json require an object request body",
        )
    })?;
    for (entries, typed) in [(fields, false), (fields_json, true)] {
        for entry in entries {
            let (key, raw) = entry.split_once('=').ok_or_else(|| {
                HostFailure::validation(
                    "invalid_field_syntax",
                    format!("field `{entry}` must be KEY=VALUE"),
                )
            })?;
            if key.is_empty() {
                return Err(HostFailure::validation(
                    "invalid_field_syntax",
                    "field key must not be empty",
                ));
            }
            let value = if typed {
                serde_json::from_str(raw).map_err(|error| {
                    HostFailure::validation(
                        "invalid_field_json",
                        format!("--field-json value for `{key}` is not valid JSON: {error}"),
                    )
                })?
            } else {
                Value::String(raw.to_string())
            };
            if map.insert(key.to_string(), value).is_some() {
                return Err(HostFailure::validation(
                    "duplicate_field_key",
                    format!("field `{key}` was set more than once"),
                ));
            }
        }
    }
    let bytes = encode_request_body(&body)?;
    Ok((body, bytes))
}

/// Serialize a body the CLI assembled itself (field flags, a later page)
/// into the exact bytes it sends, under the same limit as a supplied body.
fn encode_request_body(body: &Value) -> std::result::Result<Vec<u8>, HostFailure> {
    let bytes = serde_json::to_vec(body)
        .map_err(|error| HostFailure::new("server", "serialize_body", error.to_string()))?;
    if bytes.len() > MAX_REQUEST_BYTES {
        return Err(request_body_too_large());
    }
    Ok(bytes)
}

fn request_body_too_large() -> HostFailure {
    HostFailure::validation(
        "request_body_too_large",
        format!("request body exceeds the {MAX_REQUEST_BYTES}-byte Headless limit"),
    )
}

fn read_data(data: Option<&str>) -> std::result::Result<Vec<u8>, HostFailure> {
    let mut bytes = match data {
        None => b"{}".to_vec(),
        Some("-") => read_limited(io::stdin().lock(), "stdin")?,
        Some(value) if value.starts_with('@') => {
            let path = &value[1..];
            if path.is_empty() {
                return Err(HostFailure::validation(
                    "invalid_data_source",
                    "--data @file requires a non-empty file path",
                ));
            }
            let file = fs::File::open(path).map_err(|error| {
                HostFailure::validation(
                    "data_file_unreadable",
                    format!("cannot open request body file: {error}"),
                )
            })?;
            read_limited(file, "request body file")?
        }
        Some(value) => value.as_bytes().to_vec(),
    };
    if bytes.len() > MAX_REQUEST_BYTES {
        bytes.clear();
        return Err(request_body_too_large());
    }
    Ok(bytes)
}

fn read_limited(reader: impl Read, source: &str) -> std::result::Result<Vec<u8>, HostFailure> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            HostFailure::validation(
                "data_read_failed",
                format!("failed to read {source}: {error}"),
            )
        })?;
    Ok(bytes)
}

fn validate_body(
    command: &HostCatalogCommand,
    body: &Value,
) -> std::result::Result<(), HostFailure> {
    match shared_contract()?.validate_input(&command.name, body) {
        Ok(()) => Ok(()),
        Err(error) => {
            let violations = contract_violations(error)?;
            Err(HostFailure::validation(
                "invalid_request_body",
                format!(
                    "request body does not match the `{}` input schema",
                    command.name
                ),
            )
            .with_details(json!({ "violations": violations })))
        }
    }
}

fn validate_completed_output(
    command: &HostCatalogCommand,
    body: &Value,
    strict: bool,
) -> std::result::Result<OutputValidation, HostFailure> {
    if !command.output_typed {
        return Ok(OutputValidation {
            status: "untyped",
            violations: Vec::new(),
        });
    }
    let violations = match shared_contract()?.validate_output(&command.name, body) {
        Ok(()) => {
            return Ok(OutputValidation {
                status: "valid",
                violations: Vec::new(),
            })
        }
        Err(error) => contract_violations(error)?,
    };
    if strict {
        return Err(HostFailure::new(
            "contract",
            "invalid_server_output",
            format!(
                "Headless command `{}` returned data that violates its output contract",
                command.name
            ),
        )
        .with_exit(6)
        .with_details(json!({ "violations": violations })));
    }
    Ok(OutputValidation {
        status: "invalid",
        violations,
    })
}

fn shared_contract(
) -> std::result::Result<&'static cognia_headless_contract::HeadlessContract, HostFailure> {
    match HEADLESS_CONTRACT.get_or_init(|| {
        cognia_headless_contract::HeadlessContract::embedded().map_err(|error| error.to_string())
    }) {
        Ok(contract) => Ok(contract),
        Err(error) => Err(HostFailure::configuration(
            "invalid_embedded_catalog",
            format!("embedded Headless contract cannot compile: {error}"),
        )),
    }
}

fn contract_violations(
    error: cognia_headless_contract::ContractViolation,
) -> std::result::Result<Vec<String>, HostFailure> {
    match error {
        cognia_headless_contract::ContractViolation::Invalid { violations, .. } => Ok(violations),
        cognia_headless_contract::ContractViolation::UnknownCommand { command } => {
            Err(HostFailure::configuration(
                "missing_embedded_schema",
                format!("embedded Headless catalog has no contract for `{command}`"),
            ))
        }
    }
}

fn resolve_idempotency_key(
    command: &HostCatalogCommand,
    explicit: Option<&str>,
) -> std::result::Result<Option<String>, HostFailure> {
    if command.idempotency != "required" {
        if explicit.is_some() {
            return Err(HostFailure::validation(
                "idempotency_key_forbidden",
                "this structurally idempotent command does not accept --idempotency-key",
            ));
        }
        return Ok(None);
    }
    let value = explicit
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    Uuid::parse_str(&value).map_err(|_| {
        HostFailure::validation(
            "invalid_idempotency_key",
            "--idempotency-key must be a UUID",
        )
    })?;
    Ok(Some(value))
}

fn require_confirmation(
    command: &HostCatalogCommand,
    ui: &mut RuntimeUi,
) -> std::result::Result<(), HostFailure> {
    if command.risk == "low" || ui.flags.yes {
        return Ok(());
    }
    let prompt = format!(
        "Execute {}-risk Headless command `{}`?",
        command.risk, command.name
    );
    match ui.prompter().confirm(&prompt, false, "--yes") {
        Ok(true) => Ok(()),
        Ok(false) => Err(HostFailure::new(
            "confirmation",
            "confirmation_declined",
            "the operation was not sent because confirmation was declined",
        )
        .with_exit(4)),
        Err(_) => Err(HostFailure::new(
            "confirmation",
            "confirmation_required",
            "this high-risk operation requires an interactive confirmation or user-approved --yes",
        )
        .with_exit(4)),
    }
}

fn redact_values(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| (key.clone(), redact_values(value)))
                .collect(),
        ),
        Value::Array(values) => {
            Value::Array(values.first().map(redact_values).into_iter().collect())
        }
        Value::String(_) => json!("<redacted:string>"),
        Value::Number(_) => json!("<redacted:number>"),
        Value::Bool(_) => json!("<redacted:boolean>"),
        Value::Null => Value::Null,
    }
}

fn resolve_config(config: &HostConfig) -> std::result::Result<ResolvedConfig, HostFailure> {
    let base_url = validate_server_url(&config.server_url)?;
    let data_dir = config.data_dir.clone().unwrap_or_else(default_data_dir);
    let ca_cert = config
        .ca_cert
        .clone()
        .unwrap_or_else(|| data_dir.join("cognia").join("companion").join("tls.pem"));
    Ok(ResolvedConfig {
        base_url,
        data_dir,
        ca_cert,
        server_bin: config.server_bin.clone(),
    })
}

fn validate_server_url(value: &str) -> std::result::Result<Url, HostFailure> {
    let url = Url::parse(value).map_err(|error| {
        HostFailure::configuration(
            "invalid_server_url",
            format!("COGNIA server URL is invalid: {error}"),
        )
    })?;
    if url.scheme() != "https" {
        return Err(HostFailure::configuration(
            "https_required",
            "Headless server URL must use https",
        ));
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(HostFailure::configuration(
            "invalid_server_url",
            "Headless server URL must be an origin without credentials, path, query, or fragment",
        ));
    }
    let loopback = match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    if !loopback {
        return Err(HostFailure::configuration(
            "loopback_required",
            "Headless service tokens may only be used with a literal loopback host",
        ));
    }
    if matches!(url.host(), Some(Host::Domain(_))) {
        let port = url.port_or_known_default().unwrap_or(443);
        let addresses: Vec<_> = (url.host_str().unwrap_or("localhost"), port)
            .to_socket_addrs()
            .map_err(|_| {
                HostFailure::configuration(
                    "loopback_resolution_failed",
                    "localhost could not be resolved",
                )
            })?
            .collect();
        if addresses.is_empty() || addresses.iter().any(|address| !address.ip().is_loopback()) {
            return Err(HostFailure::configuration(
                "loopback_resolution_failed",
                "localhost must resolve exclusively to loopback addresses",
            ));
        }
    }
    Ok(url)
}

fn default_data_dir() -> PathBuf {
    dirs::data_dir()
        .map(|dir| dir.join("cognia-server"))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Read the one certificate this client trusts: the Host's own.
fn read_trusted_certificate(
    path: &Path,
) -> std::result::Result<CertificateDer<'static>, HostFailure> {
    let pem = fs::read(path).map_err(|error| {
        HostFailure::configuration(
            "ca_cert_unreadable",
            format!("cannot read Headless CA certificate: {error}"),
        )
    })?;
    CertificateDer::from_pem_slice(&pem).map_err(|error| {
        HostFailure::configuration(
            "invalid_ca_cert",
            format!("Headless CA certificate is not valid PEM: {error}"),
        )
    })
}

/// Trust exactly the Host's certificate, and check its host name against it.
///
/// Both clients in this file verify with rustls, not the platform TLS stack.
/// The Host signs its own certificate for ten years and names no extended key
/// usage (`cognia-companion-connectivity/src/tls.rs`). macOS refuses every such
/// server certificate, even one named as the trust anchor.
fn build_tls_config(path: &Path) -> std::result::Result<Arc<rustls::ClientConfig>, HostFailure> {
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(read_trusted_certificate(path)?)
        .map_err(|error| {
            HostFailure::configuration(
                "invalid_ca_cert",
                format!("Headless CA certificate cannot be trusted: {error}"),
            )
        })?;
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|error| {
        HostFailure::configuration(
            "tls_configuration_failed",
            format!("cannot construct TLS trust configuration: {error}"),
        )
    })?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(Arc::new(config))
}

fn build_agent(resolved: &ResolvedConfig) -> std::result::Result<ureq::Agent, HostFailure> {
    let certificate = read_trusted_certificate(&resolved.ca_cert)?;
    let tls_config = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::Specific(Arc::new(vec![
            ureq::tls::Certificate::from_der(&certificate).to_owned(),
        ])))
        .build();
    Ok(ureq::Agent::config_builder()
        .tls_config(tls_config)
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_global(Some(REQUEST_TIMEOUT_CAP))
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(concat!("cognia/", env!("CARGO_PKG_VERSION")))
        .build()
        .new_agent())
}

/// Read the service token from `COGNIA_SERVICE_TOKEN`, or have the colocated
/// `cognia-server issue-service-token` print one. The issuer runs under
/// `deadline`: past it the child is killed and the call times out instead of
/// hanging on a stuck issuer.
fn resolve_service_token(
    resolved: &ResolvedConfig,
    deadline: Instant,
) -> std::result::Result<String, HostFailure> {
    if let Some(value) = std::env::var_os("COGNIA_SERVICE_TOKEN") {
        let token = value.into_string().map_err(|_| {
            HostFailure::authentication(
                "invalid_service_token",
                "COGNIA_SERVICE_TOKEN is not valid UTF-8",
            )
        })?;
        return validate_service_token(token, "COGNIA_SERVICE_TOKEN");
    }
    issue_service_token(resolved, deadline)
}

/// Run `cognia-server issue-service-token`, killing it if it is still
/// running at `deadline`.
fn issue_service_token(
    resolved: &ResolvedConfig,
    deadline: Instant,
) -> std::result::Result<String, HostFailure> {
    let binary = resolve_server_binary(resolved);
    let issuer_unavailable = || {
        HostFailure::authentication(
            "token_issuer_unavailable",
            "could not execute cognia-server to issue a local service token",
        )
    };
    let mut child = Command::new(&binary)
        .arg("issue-service-token")
        .env("COGNIA_DATA_DIR", &resolved.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| issuer_unavailable())?;
    // Drain stdout on its own thread so a chatty issuer cannot block on a
    // full pipe while this thread waits for it to exit.
    let mut stdout = child.stdout.take().ok_or_else(issuer_unavailable)?;
    let (stdout_tx, stdout_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout_tx.send(stdout.read_to_end(&mut bytes).map(|_| bytes));
    });
    let token_timeout = || call_timeout("issuing a service token", false);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(token_timeout());
            }
            Ok(None) => sleep_within(Duration::from_millis(10), deadline),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(issuer_unavailable());
            }
        }
    };
    if !status.success() {
        return Err(HostFailure::authentication(
            "token_issuance_failed",
            "cognia-server could not issue a service token for the selected data directory",
        ));
    }
    // A grandchild that inherited the pipe can hold it open after the issuer
    // exits; the read is bounded by the same deadline.
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout = match stdout_rx.recv_timeout(remaining) {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return Err(issuer_unavailable()),
        Err(_) => return Err(token_timeout()),
    };
    let token = String::from_utf8(stdout).map_err(|_| {
        HostFailure::authentication(
            "invalid_issued_token",
            "cognia-server returned a non-UTF-8 service token",
        )
    })?;
    validate_service_token(token, "cognia-server")
}

fn validate_service_token(value: String, source: &str) -> std::result::Result<String, HostFailure> {
    let token = value.trim().to_string();
    if token.is_empty() || token.lines().count() != 1 {
        let code = if source == "COGNIA_SERVICE_TOKEN" {
            "invalid_service_token"
        } else {
            "invalid_issued_token"
        };
        return Err(HostFailure::authentication(
            code,
            format!("{source} did not provide one non-empty service token"),
        ));
    }
    Ok(token)
}

fn resolve_server_binary(resolved: &ResolvedConfig) -> PathBuf {
    if let Some(path) = &resolved.server_bin {
        return path.clone();
    }
    if let Ok(current) = std::env::current_exe() {
        let sibling = current.with_file_name(if cfg!(windows) {
            "cognia-server.exe"
        } else {
            "cognia-server"
        });
        if sibling.is_file() {
            return sibling;
        }
    }
    PathBuf::from("cognia-server")
}

fn executable_available(path: &Path) -> bool {
    if path.is_file() {
        return true;
    }
    if path.components().count() != 1 {
        return false;
    }
    std::env::var_os("PATH").is_some_and(|search_path| {
        std::env::split_paths(&search_path).any(|directory| directory.join(path).is_file())
    })
}

/// How far a failed RPC exchange may be repeated, from the command's declared
/// idempotency (`protocol/companion-commands.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetryPolicy {
    /// `required` (the server dedupes on the Idempotency-Key) or `structural`
    /// (repeating changes nothing): any transport failure may be retried.
    AnyTransportFailure,
    /// `forbidden`, or a declaration this CLI does not know: the request
    /// carries no key the server could dedupe on, so only an attempt that
    /// provably never reached the server may be repeated.
    UnsentOnly,
}

impl RetryPolicy {
    fn for_command(command: &HostCatalogCommand) -> Self {
        match command.idempotency.as_str() {
            "required" | "structural" => Self::AnyTransportFailure,
            _ => Self::UnsentOnly,
        }
    }
}

/// Whether a ureq 3.4 error proves the request never left the client, so not
/// even a command without an idempotency key can have run.
///
/// Only failures raised before ureq writes the request head qualify: name
/// resolution (`HostNotFound`, `Timeout::Resolve`), a connector chain that
/// produced no connection (`ConnectionFailed`), a timeout while connecting or
/// in the TLS handshake (`Timeout::Connect`), a refused server certificate
/// (rustls checks it before any application data; ureq hands the error over
/// inside `Io`), and a refused TCP connect (`Io` with `ConnectionRefused`,
/// which an established socket never reports; a peer reset there is
/// `ConnectionReset`). `Timeout::Global`
/// and `Timeout::PerCall` name the budget, not the phase, so they may fire
/// after the request was written; they and every other I/O, protocol or body
/// error do not qualify.
fn request_provably_unsent(error: &ureq::Error) -> bool {
    match error {
        ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => true,
        ureq::Error::Timeout(timeout) => {
            matches!(timeout, ureq::Timeout::Resolve | ureq::Timeout::Connect)
        }
        ureq::Error::Io(error) => {
            error.kind() == io::ErrorKind::ConnectionRefused || is_refused_certificate(error)
        }
        _ => false,
    }
}

fn is_refused_certificate(error: &io::Error) -> bool {
    error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
        .is_some_and(|error| matches!(error, rustls::Error::InvalidCertificate(_)))
}

const RPC_ATTEMPTS: u64 = 3;

#[allow(clippy::too_many_arguments)]
fn post_rpc_with_retry(
    agent: &ureq::Agent,
    resolved: &ResolvedConfig,
    token: &str,
    name: &str,
    body: &[u8],
    idempotency_key: Option<&str>,
    retry: RetryPolicy,
    deadline: Instant,
) -> std::result::Result<HttpOutcome, HostFailure> {
    let endpoint = resolved
        .base_url
        .join(&format!("internal/_rpc/{name}"))
        .map_err(|_| HostFailure::configuration("invalid_rpc_url", "cannot build RPC URL"))?;
    // Whether any attempt may have reached the server.
    let mut maybe_sent = false;
    for attempt in 1..=RPC_ATTEMPTS {
        let Some(timeout) = exchange_timeout(deadline) else {
            return Err(rpc_deadline_failure(maybe_sent, retry));
        };
        let mut request = agent
            .post(endpoint.as_str())
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Authorization", format!("Bearer {token}"))
            .content_type("application/json");
        if let Some(key) = idempotency_key {
            request = request.header("Idempotency-Key", key);
        }
        // The exact bytes that were validated, size-checked and hashed.
        let error = match request.send(body) {
            Ok(response) if response.status().is_success() => {
                return parse_response(response).map_err(|failure| {
                    if exchange_timeout(deadline).is_none() {
                        rpc_deadline_failure(true, retry)
                    } else {
                        failure
                    }
                });
            }
            Ok(response) => {
                return Err(server_failure(response.status().as_u16(), response));
            }
            Err(error) => error,
        };
        let unsent = request_provably_unsent(&error);
        maybe_sent |= !unsent;
        if exchange_timeout(deadline).is_none() {
            return Err(rpc_deadline_failure(maybe_sent, retry));
        }
        if attempt == RPC_ATTEMPTS || (retry == RetryPolicy::UnsentOnly && !unsent) {
            return Err(rpc_transport_failure(&error, attempt, maybe_sent, retry));
        }
        sleep_within(Duration::from_millis(100 * attempt), deadline);
    }
    unreachable!("the final attempt always returns")
}

/// After an attempt that may have reached the server, a command without an
/// idempotency key must not be presented as safe to repeat.
fn unsafe_to_repeat(maybe_sent: bool, retry: RetryPolicy) -> bool {
    maybe_sent && retry == RetryPolicy::UnsentOnly
}

fn rpc_deadline_failure(maybe_sent: bool, retry: RetryPolicy) -> HostFailure {
    let phase = if maybe_sent {
        "waiting for the Headless RPC response"
    } else {
        "connecting to the Headless server"
    };
    call_timeout(phase, maybe_sent).with_retryable(!unsafe_to_repeat(maybe_sent, retry))
}

fn rpc_transport_failure(
    cause: &ureq::Error,
    attempts: u64,
    maybe_sent: bool,
    retry: RetryPolicy,
) -> HostFailure {
    let unsafe_repeat = unsafe_to_repeat(maybe_sent, retry);
    let message = if unsafe_repeat {
        "the connection to the loopback Headless server failed after the request may have \
         reached it; this command takes no idempotency key, so it was not repeated. Verify \
         state before calling it again"
            .to_string()
    } else {
        format!("could not reach the loopback Headless server after {attempts} attempt(s)")
    };
    HostFailure::transport("rpc_transport_failed", message)
        .with_retryable(!unsafe_repeat)
        .with_details(json!({
            "attempts": attempts,
            "cause": cause.to_string(),
            "requestMayHaveBeenSent": maybe_sent,
        }))
}

/// Read a durable operation. A GET changes nothing, so every transport
/// failure may be retried, within `deadline`.
fn poll_operation_with_retry(
    agent: &ureq::Agent,
    resolved: &ResolvedConfig,
    token: &str,
    operation_id: &str,
    deadline: Instant,
) -> std::result::Result<HttpOutcome, HostFailure> {
    Uuid::parse_str(operation_id).map_err(|_| {
        HostFailure::new(
            "server",
            "invalid_operation_id",
            "the Headless server returned a non-UUID operation id",
        )
        .with_exit(6)
    })?;
    let endpoint = resolved
        .base_url
        .join(&format!("internal/operations/{operation_id}"))
        .map_err(|_| {
            HostFailure::configuration("invalid_operation_url", "cannot build operation URL")
        })?;
    let poll_timeout = || call_timeout("polling the durable operation", true);
    for attempt in 1..=RPC_ATTEMPTS {
        let Some(timeout) = exchange_timeout(deadline) else {
            return Err(poll_timeout());
        };
        match agent
            .get(endpoint.as_str())
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Authorization", format!("Bearer {token}"))
            .call()
        {
            Ok(response) if response.status().is_success() => {
                let outcome = parse_response(response).map_err(|failure| {
                    if exchange_timeout(deadline).is_none() {
                        poll_timeout()
                    } else {
                        failure
                    }
                })?;
                return parse_operation_response(outcome);
            }
            Ok(response) => {
                return Err(server_failure(response.status().as_u16(), response));
            }
            Err(_) if exchange_timeout(deadline).is_none() => return Err(poll_timeout()),
            Err(_) if attempt < RPC_ATTEMPTS => {
                sleep_within(Duration::from_millis(100 * attempt), deadline);
            }
            Err(_) => {
                return Err(HostFailure::transport(
                    "operation_poll_failed",
                    "could not poll the durable Headless operation after three attempts",
                ))
            }
        }
    }
    unreachable!("the final attempt always returns")
}

/// Read the ADR-0175 Operation document the operation route answers
/// (`crates/cognia-companion-security/src/operations.rs`): while `done` is
/// false the operation still runs; once true, `result` or `error` is final.
/// A body without a boolean `done` is not that document.
fn parse_operation_response(outcome: HttpOutcome) -> std::result::Result<HttpOutcome, HostFailure> {
    let Some(done) = outcome.body.get("done").and_then(Value::as_bool) else {
        return Err(HostFailure::new(
            "server",
            "invalid_operation_response",
            "the Headless operation response is not an Operation document: it has no boolean `done`",
        )
        .with_status(outcome.status)
        .with_exit(6));
    };
    if !done {
        return Ok(HttpOutcome {
            status: 202,
            body: outcome.body,
        });
    }
    if outcome.body.get("status").and_then(Value::as_str) == Some("cancelled") {
        return Err(HostFailure::new(
            "server",
            "operation_cancelled",
            "the operation was cancelled",
        )
        .with_exit(6));
    }
    if let Some(error) = outcome.body.get("error").filter(|value| !value.is_null()) {
        let status = error
            .get("status")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok())
            .unwrap_or(500);
        return Err(server_failure_from_detail(status, error));
    }
    if let Some(result) = outcome.body.get("result") {
        return Ok(HttpOutcome {
            status: 200,
            body: result.clone(),
        });
    }
    Err(HostFailure::new(
        "server",
        "invalid_operation_response",
        "completed operation has no result or error",
    )
    .with_exit(6))
}

fn parse_response(
    mut response: ureq::http::Response<ureq::Body>,
) -> std::result::Result<HttpOutcome, HostFailure> {
    let status = response.status().as_u16();
    let body = response.body_mut().read_to_string().map_err(|_| {
        HostFailure::new(
            "server",
            "response_read_failed",
            "the Headless server response could not be read",
        )
        .with_exit(6)
    })?;
    let body = serde_json::from_str(&body).map_err(|_| {
        HostFailure::new(
            "server",
            "invalid_server_json",
            "the Headless server returned a non-JSON response",
        )
        .with_status(status)
        .with_exit(6)
    })?;
    Ok(HttpOutcome { status, body })
}

fn server_failure(status: u16, mut response: ureq::http::Response<ureq::Body>) -> HostFailure {
    let body = response
        .body_mut()
        .read_to_string()
        .ok()
        .and_then(|body| serde_json::from_str::<Value>(&body).ok())
        .unwrap_or_else(|| json!({}));
    let detail = body.get("error").unwrap_or(&body);
    server_failure_from_detail(status, detail)
}

fn server_failure_from_detail(status: u16, detail: &Value) -> HostFailure {
    let code = detail
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("headless_rpc_failed");
    let message = detail
        .get("detail")
        .or_else(|| detail.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("the Headless server rejected the RPC request");
    let retryable = detail
        .get("retryable")
        .and_then(Value::as_bool)
        .unwrap_or(status >= 500);
    let mut failure_type = "server";
    let mut exit = 6;
    if status == 401 {
        failure_type = "authentication";
        exit = 3;
    }
    HostFailure::new(failure_type, code, message)
        .with_status(status)
        .with_exit(exit)
        .with_details(detail.get("details").cloned().unwrap_or_else(|| json!({})))
        .with_retryable(retryable)
}

impl HostFailure {
    fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }
}

/// The success document `call` and `operation` print (before `--query`):
/// the raw result for `--format raw`, otherwise the envelope. `operation`
/// may not know the command, which leaves its `rpcCommand` and catalog
/// metadata `null` while keeping the same shape.
#[allow(clippy::too_many_arguments)]
fn call_success_document(
    action: &str,
    rpc_command: Option<&str>,
    command: Option<&HostCatalogCommand>,
    state: &str,
    data: Value,
    idempotency_key: Option<&str>,
    operation_id: Option<&str>,
    output_validation: Option<&OutputValidation>,
    pages: Option<u64>,
    format: HostCallFormat,
) -> Value {
    match format {
        HostCallFormat::Raw => data,
        HostCallFormat::Json => json!({
            "schemaVersion": 1,
            "ok": true,
            "action": action,
            "rpcCommand": rpc_command,
            "state": state,
            "data": data,
            "meta": {
                "category": command.map(|command| &command.category),
                "resource": command.map(|command| &command.resource),
                "risk": command.map(|command| &command.risk),
                "approval": command.map(|command| &command.approval),
                "outputTyped": command.map(|command| command.output_typed),
                "outputValidation": output_validation,
                "idempotencyKey": idempotency_key,
                "operationId": operation_id,
                "pages": pages,
            }
        }),
    }
}

/// Print a call result through `--query`. The expression's syntax was
/// checked before the call; a miss here means the RPC already ran, so the
/// failure says so and carries what is needed to re-read instead of repeat.
fn print_call_output(
    document: &Value,
    query: Option<&str>,
    state: &str,
    operation_id: Option<&str>,
    idempotency_key: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    let Some(expression) = query else {
        return print_json(document);
    };
    let selected = crate::shared::json_path::project(document, expression).map_err(|message| {
        HostFailure::validation(
            "query_no_match",
            format!(
                "the call is {state}, but --query matched nothing in its output ({message}); \
                 re-read state instead of repeating the call"
            ),
        )
        .with_details(json!({
            "state": state,
            "operationId": operation_id,
            "idempotencyKey": idempotency_key,
        }))
    })?;
    print_json(&selected)
}

fn run_doctor(
    catalog: &HostCatalog,
    config: &HostConfig,
    offline: bool,
    format: HostSchemaFormat,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    reject_query_unless_json(query, matches!(format, HostSchemaFormat::Json))?;
    let (checks, terminal) = probe_host_plane(catalog, config, offline);
    if let Some(failure) = terminal {
        return Err(failure);
    }
    let ok = checks
        .iter()
        .all(|check| check.get("status").and_then(Value::as_str) != Some("fail"));
    if !ok {
        return Err(HostFailure::configuration(
            "doctor_failed",
            "one or more local Headless checks failed",
        )
        .with_details(json!({"checks": checks})));
    }
    match format {
        HostSchemaFormat::Json => print_projected(
            &json!({
                "schemaVersion":1,"ok":true,"action":"doctor","offline":offline,"checks":checks
            }),
            query,
        ),
        HostSchemaFormat::Human if quiet() => Ok(()),
        HostSchemaFormat::Human => {
            for check in checks {
                println!(
                    "[{:<4}] {}: {}",
                    check["status"].as_str().unwrap_or("?"),
                    check["name"].as_str().unwrap_or("check"),
                    doctor_check_detail(&check)
                );
            }
            Ok(())
        }
    }
}

pub(crate) fn doctor_check_detail(check: &Value) -> &str {
    check["detail"]
        .as_str()
        .or_else(|| check["detail"]["summary"].as_str())
        .unwrap_or("")
}

/// Collect the doctor checks without printing — shared by `host doctor`
/// and the top-level `cognia status` overview. Returns the checks gathered
/// so far plus the terminal failure (if any) that aborted the probe.
pub(crate) fn probe_host_plane(
    catalog: &HostCatalog,
    config: &HostConfig,
    offline: bool,
) -> (Vec<Value>, Option<HostFailure>) {
    let resolved = match resolve_config(config) {
        Ok(resolved) => resolved,
        Err(failure) => return (Vec::new(), Some(failure)),
    };
    let credential_source = if let Some(token) = std::env::var_os("COGNIA_SERVICE_TOKEN") {
        let valid = token
            .into_string()
            .ok()
            .and_then(|token| validate_service_token(token, "COGNIA_SERVICE_TOKEN").ok())
            .is_some();
        json!({"name":"credential-source","status":if valid{"ok"}else{"fail"},"detail":"env"})
    } else {
        let issuer = resolve_server_binary(&resolved);
        json!({"name":"credential-source","status":if executable_available(&issuer){"ok"}else{"fail"},"detail":"issued"})
    };
    let mut checks = vec![
        json!({"name":"catalog","status":"ok","detail":format!("{} commands, {}", catalog.commands.len(), catalog.catalog_hash)}),
        json!({"name":"server-url","status":"ok","detail":resolved.base_url.origin().ascii_serialization()}),
        json!({"name":"data-dir","status":if resolved.data_dir.is_dir(){"ok"}else{"fail"},"detail":resolved.data_dir.display().to_string()}),
        storage::check(&resolved.data_dir),
        json!({"name":"ca-cert","status":if resolved.ca_cert.is_file(){"ok"}else{"fail"},"detail":resolved.ca_cert.display().to_string()}),
        credential_source,
    ];
    if !offline {
        let agent = match build_agent(&resolved) {
            Ok(agent) => agent,
            Err(failure) => return (checks, Some(failure)),
        };
        for (path, expected) in [("healthz", Some(catalog)), ("readyz", None)] {
            match probe_json(&agent, &resolved, path, expected) {
                Ok(check) => checks.push(check),
                Err(failure) => return (checks, Some(failure)),
            }
        }
        let deadline = Instant::now() + UNTIMED_COMMAND_BUDGET;
        let token = match resolve_service_token(&resolved, deadline) {
            Ok(token) => token,
            Err(failure) => return (checks, Some(failure)),
        };
        let safe = match find_command(catalog, "host_capabilities") {
            Ok(command) => command,
            Err(failure) => return (checks, Some(failure)),
        };
        if let Err(failure) = validate_body(safe, &json!({})) {
            return (checks, Some(failure));
        }
        if let Err(failure) = post_rpc_with_retry(
            &agent,
            &resolved,
            &token,
            "host_capabilities",
            b"{}",
            None,
            RetryPolicy::for_command(safe),
            deadline,
        ) {
            return (checks, Some(failure));
        }
        checks.push(json!({"name":"authenticated-rpc","status":"ok","detail":"host_capabilities"}));
    }
    (checks, None)
}

fn probe_json(
    agent: &ureq::Agent,
    resolved: &ResolvedConfig,
    path: &str,
    expected_contract: Option<&HostCatalog>,
) -> std::result::Result<Value, HostFailure> {
    let url = resolved
        .base_url
        .join(path)
        .map_err(|_| HostFailure::configuration("invalid_probe_url", "cannot build probe URL"))?;
    match agent.get(url.as_str()).call() {
        Ok(mut response) if response.status().is_success() => {
            let status = response.status().as_u16();
            let body: Value = response.body_mut().read_json().map_err(|_| {
                HostFailure::new(
                    "server",
                    "invalid_probe_response",
                    format!("/{path} returned invalid JSON"),
                )
                .with_exit(6)
            })?;
            if let Some(catalog) = expected_contract {
                validate_server_contract_identity(&body, catalog)?;
            }
            Ok(json!({"name":path,"status":"ok","detail":format!("HTTP {status}")}))
        }
        Ok(response) => Err(HostFailure::new(
            "server",
            "probe_failed",
            format!("/{path} returned HTTP {}", response.status().as_u16()),
        )
        .with_status(response.status().as_u16())
        .with_exit(6)),
        Err(error) => Err(HostFailure::transport(
            "probe_transport_failed",
            format!("could not reach /{path}"),
        )
        .with_details(json!({ "cause": error.to_string() }))),
    }
}

fn validate_server_contract_identity(
    body: &Value,
    catalog: &HostCatalog,
) -> std::result::Result<(), HostFailure> {
    let identity = body.get("headlessContract").and_then(Value::as_object);
    let server_hash = identity
        .and_then(|value| value.get("catalogHash"))
        .and_then(Value::as_str);
    let server_version = identity
        .and_then(|value| value.get("schemaVersion"))
        .and_then(Value::as_u64);
    if server_hash == Some(catalog.catalog_hash.as_str())
        && server_version == Some(u64::from(catalog.schema_version))
    {
        return Ok(());
    }
    Err(HostFailure::new(
        "server",
        "headless_contract_mismatch",
        "the CLI catalog does not match the running Headless server",
    )
    .with_exit(6)
    .with_details(json!({
        "clientCatalogHash": catalog.catalog_hash,
        "clientSchemaVersion": catalog.schema_version,
        "serverCatalogHash": server_hash,
        "serverSchemaVersion": server_version,
    })))
}

fn run_events(
    config: &HostConfig,
    since: Option<u64>,
    event_filters: &[String],
    max_events: Option<u64>,
    query: Option<&str>,
) -> std::result::Result<(), HostFailure> {
    if max_events == Some(0) {
        return Ok(());
    }
    // Reject a malformed expression before the socket opens — projection
    // errors mid-stream would otherwise surface only after reconnects.
    if let Some(expression) = query {
        crate::shared::json_path::validate(expression)
            .map_err(|message| HostFailure::validation("invalid_query", message))?;
    }
    let resolved = resolve_config(config)?;
    let tls = build_tls_config(&resolved.ca_cert)?;
    let token = resolve_service_token(&resolved, Instant::now() + UNTIMED_COMMAND_BUDGET)?;
    let stop = Arc::new(AtomicBool::new(false));
    let signal_stop = stop.clone();
    ctrlc::set_handler(move || signal_stop.store(true, Ordering::SeqCst)).map_err(|_| {
        HostFailure::configuration("signal_handler_failed", "could not install Ctrl+C handler")
    })?;
    let mut progress = EventProgress {
        cursor: since,
        ..EventProgress::default()
    };
    let mut failures = 0_u8;
    while !stop.load(Ordering::SeqCst) {
        let emitted_before = progress.emitted;
        progress.ready = false;
        let failure = match stream_events_once(
            &resolved,
            &token,
            tls.clone(),
            event_filters,
            max_events,
            query,
            &stop,
            &mut progress,
            &mut |line| println!("{line}"),
        ) {
            Ok(()) => return Ok(()),
            // Only transport failures earn a reconnect — a deterministic
            // protocol, configuration, or server error must surface
            // immediately instead of being retried and masked.
            Err(failure) if is_retryable_stream_failure(&failure) => failure,
            Err(failure) => return Err(failure),
        };
        // A connection the Host answered was a working one, however quiet.
        failures = if progress.ready || progress.emitted > emitted_before {
            1
        } else {
            failures + 1
        };
        if failures >= 3 {
            return Err(HostFailure::transport(
                "event_reconnect_exhausted",
                "the Headless event stream failed three consecutive times",
            )
            .with_details(json!({
                "cursor": progress.cursor,
                "lastError": {
                    "code": failure.code,
                    "message": failure.message,
                    "details": failure.details,
                },
            })));
        }
        thread::sleep(Duration::from_millis(250 * u64::from(failures)));
    }
    Ok(())
}

/// How far the event stream has got. It outlives a connection, so a stream
/// that breaks after printing events resumes behind them.
#[derive(Debug, Default)]
struct EventProgress {
    /// The sequence number a reconnect resumes after.
    cursor: Option<u64>,
    emitted: u64,
    /// Whether the current connection reached the Host's `stream_ready`.
    ready: bool,
}

/// The same rule as the Host's channel catalog: an exact name, or a family
/// ending in `*`.
fn channel_matches(pattern: &str, channel: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => channel.starts_with(prefix),
        None => pattern == channel,
    }
}

/// Which stream failures earn a reconnect: only transport errors are
/// transient. `resync`, `server`, `configuration`, and authentication
/// failures are deterministic — retrying them only masks the real error.
fn is_retryable_stream_failure(failure: &HostFailure) -> bool {
    failure.error_type == "transport"
}

/// Read one event connection until it is stopped, reaches `max_events`
/// (`Ok`), or breaks (`Err`).
#[allow(clippy::too_many_arguments)]
fn stream_events_once(
    resolved: &ResolvedConfig,
    token: &str,
    tls: Arc<rustls::ClientConfig>,
    channels: &[String],
    max_events: Option<u64>,
    query: Option<&str>,
    stop: &AtomicBool,
    progress: &mut EventProgress,
    emit: &mut dyn FnMut(&str),
) -> std::result::Result<(), HostFailure> {
    let host = match resolved.base_url.host() {
        Some(Host::Domain(domain)) => domain.to_string(),
        Some(Host::Ipv4(ip)) => ip.to_string(),
        // Without the brackets the URL writes around it.
        Some(Host::Ipv6(ip)) => ip.to_string(),
        None => {
            return Err(HostFailure::configuration(
                "invalid_server_url",
                "server host is missing",
            ))
        }
    };
    let port = resolved.base_url.port_or_known_default().unwrap_or(443);
    let mut stream = connect_loopback(&host, port)?;
    stream.set_read_timeout(Some(EVENT_READ_TIMEOUT)).ok();
    let mut ws_url = resolved.base_url.clone();
    ws_url.set_scheme("wss").ok();
    ws_url.set_path("/internal/events");
    {
        let mut query = ws_url.query_pairs_mut();
        query.append_pair("token", token);
        if let Some(cursor) = progress.cursor {
            query.append_pair("since", &cursor.to_string());
        }
        // The Host streams a default set of channels. Naming the wanted ones
        // is the only way to receive a channel outside it.
        if !channels.is_empty() {
            query.append_pair("channels", &channels.join(","));
        }
    }
    let handshake_failure = |cause: String| {
        HostFailure::transport(
            "event_handshake_failed",
            "Headless event TLS/WebSocket handshake failed",
        )
        .with_details(json!({ "cause": cause }))
    };
    let server_name =
        ServerName::try_from(host).map_err(|error| handshake_failure(error.to_string()))?;
    let mut session = rustls::ClientConnection::new(tls, server_name)
        .map_err(|error| handshake_failure(error.to_string()))?;
    // Finish TLS first: the URL below carries the service token.
    session
        .complete_io(&mut stream)
        .map_err(|error| handshake_failure(error.to_string()))?;
    let stream = rustls::StreamOwned::new(session, stream);
    let (mut socket, _) =
        tungstenite::client(ws_url.as_str(), stream).map_err(|error| match error {
            HandshakeError::Failure(tungstenite::Error::Http(response)) => {
                refused_event_upgrade(response.status().as_u16(), response.body().as_deref())
            }
            error => handshake_failure(error.to_string()),
        })?;
    while !stop.load(Ordering::SeqCst) {
        let text = match socket.read() {
            Ok(Message::Text(text)) => text,
            Ok(Message::Ping(data)) => {
                socket.send(Message::Pong(data)).ok();
                continue;
            }
            Ok(Message::Close(_)) => {
                return Err(HostFailure::transport(
                    "event_stream_closed",
                    "the Headless server closed the event stream",
                ));
            }
            Ok(_) => continue,
            Err(error) => {
                return Err(HostFailure::transport(
                    "event_stream_closed",
                    "the Headless event connection was lost",
                )
                .with_details(json!({ "cause": error.to_string() })));
            }
        };
        let frame: Value = serde_json::from_str(&text).map_err(|_| {
            HostFailure::new(
                "server",
                "invalid_event_frame",
                "Headless events returned invalid JSON",
            )
            .with_exit(6)
        })?;
        for frame in expand_event_frames(frame)? {
            let Some(event_type) = frame.get("type").and_then(Value::as_str) else {
                continue;
            };
            match event_type {
                "ping" => {
                    socket
                        .send(Message::Text(r#"{"type":"pong"}"#.into()))
                        .map_err(|error| {
                            HostFailure::transport(
                                "event_pong_failed",
                                "could not reply to event heartbeat",
                            )
                            .with_details(json!({ "cause": error.to_string() }))
                        })?;
                    continue;
                }
                "resync_required" => {
                    return Err(HostFailure::new(
                        "resync",
                        "resync_required",
                        "the event cursor is outside retention; refresh authoritative state through RPC",
                    )
                    .with_exit(6)
                    .with_details(json!({
                        "cursor": frame.get("cursor").cloned().unwrap_or(Value::Null),
                        "lastSeen": progress.cursor,
                    })));
                }
                // The end of the replay. Everything up to its cursor has
                // already been sent, so a reconnect may start from there.
                "stream_ready" => {
                    progress.ready = true;
                    progress.cursor = progress
                        .cursor
                        .max(frame.get("cursor").and_then(Value::as_u64));
                    continue;
                }
                _ => {}
            }
            // Every business event is numbered; a frame that is not is a
            // control message this client does not need.
            let Some(seq) = frame.get("seq").and_then(Value::as_u64) else {
                continue;
            };
            if progress.cursor.is_some_and(|cursor| seq <= cursor) {
                continue;
            }
            let wanted = channels.is_empty()
                || channels
                    .iter()
                    .any(|pattern| channel_matches(pattern, event_type));
            if wanted {
                emit(&render_event(&frame, query)?);
                progress.emitted += 1;
            }
            progress.cursor = Some(seq);
            if max_events.is_some_and(|max| progress.emitted >= max) {
                return Ok(());
            }
        }
    }
    let _ = socket.close(None);
    Ok(())
}

fn render_event(frame: &Value, query: Option<&str>) -> std::result::Result<String, HostFailure> {
    let selected = match query {
        None => frame.clone(),
        Some(expression) => {
            crate::shared::json_path::project(frame, expression).map_err(|message| {
                HostFailure::new("server", "event_projection_failed", message).with_exit(6)
            })?
        }
    };
    Ok(selected.to_string())
}

/// The Host answered the WebSocket upgrade with an HTTP error. A refusal (an
/// unknown channel, a rejected token) will not change on a retry.
fn refused_event_upgrade(status: u16, body: Option<&[u8]>) -> HostFailure {
    if status >= 500 {
        return HostFailure::transport(
            "event_handshake_failed",
            format!("the Headless server answered the event stream with HTTP {status}"),
        )
        .with_status(status);
    }
    let body = body
        .and_then(|body| serde_json::from_slice::<Value>(body).ok())
        .unwrap_or_else(|| json!({}));
    server_failure_from_detail(status, body.get("error").unwrap_or(&body))
}

fn expand_event_frames(frame: Value) -> std::result::Result<Vec<Value>, HostFailure> {
    if frame.get("type").and_then(Value::as_str) != Some("event_batch") {
        return Ok(vec![frame]);
    }
    match frame.get("frames") {
        Some(Value::Array(frames)) => Ok(frames.clone()),
        _ => Err(HostFailure::new(
            "server",
            "invalid_event_frame",
            "Headless event batch must contain a frames array",
        )
        .with_exit(6)),
    }
}

fn connect_loopback(host: &str, port: u16) -> std::result::Result<TcpStream, HostFailure> {
    let addresses = (host, port).to_socket_addrs().map_err(|_| {
        HostFailure::transport(
            "event_connect_failed",
            "loopback host could not be resolved",
        )
    })?;
    for address in addresses.filter(|address| address.ip().is_loopback()) {
        if let Ok(stream) = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
            return Ok(stream);
        }
    }
    Err(HostFailure::transport(
        "event_connect_failed",
        "could not connect to Headless events on a loopback address",
    ))
}

struct EmbeddedSkill {
    name: &'static str,
    kind: &'static str,
    category: Option<&'static str>,
    content: &'static str,
    references: &'static [(&'static str, &'static str)],
}

const EMBEDDED_SKILLS: &[EmbeddedSkill] = &[
    EmbeddedSkill {
        name: "cognia-host",
        kind: "core",
        category: None,
        content: HOST_SKILL,
        references: &[("references/output-contract.md", HOST_OUTPUT_REFERENCE)],
    },
    EmbeddedSkill {
        name: "cognia-host-sessions",
        kind: "domain",
        category: Some("sessions"),
        content: HOST_SESSIONS_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-agents",
        kind: "domain",
        category: Some("agents"),
        content: HOST_AGENTS_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-tasks",
        kind: "domain",
        category: Some("tasks"),
        content: HOST_TASKS_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-automation",
        kind: "domain",
        category: Some("automation"),
        content: HOST_AUTOMATION_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-connectors",
        kind: "domain",
        category: Some("connectors"),
        content: HOST_CONNECTORS_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-extensions",
        kind: "domain",
        category: Some("extensions"),
        content: HOST_EXTENSIONS_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-knowledge",
        kind: "domain",
        category: Some("knowledge"),
        content: HOST_KNOWLEDGE_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-development",
        kind: "domain",
        category: Some("development"),
        content: HOST_DEVELOPMENT_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-system",
        kind: "domain",
        category: Some("system"),
        content: HOST_SYSTEM_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-observe",
        kind: "workflow",
        category: None,
        content: HOST_OBSERVE_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-safe-git",
        kind: "workflow",
        category: Some("development"),
        content: HOST_SAFE_GIT_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-agent-incident",
        kind: "workflow",
        category: Some("agents"),
        content: HOST_AGENT_INCIDENT_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-backup-recovery",
        kind: "workflow",
        category: Some("system"),
        content: HOST_BACKUP_RECOVERY_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-extension-rollout",
        kind: "workflow",
        category: Some("extensions"),
        content: HOST_EXTENSION_ROLLOUT_SKILL,
        references: &[],
    },
    EmbeddedSkill {
        name: "cognia-host-connector-delivery",
        kind: "workflow",
        category: Some("connectors"),
        content: HOST_CONNECTOR_DELIVERY_SKILL,
        references: &[],
    },
];

fn embedded_skill_description(
    skill: &EmbeddedSkill,
) -> std::result::Result<&'static str, HostFailure> {
    let mut lines = skill.content.lines();
    if lines.next() != Some("---") {
        return Err(HostFailure::validation(
            "invalid_embedded_skill",
            format!("embedded skill {} has no YAML frontmatter", skill.name),
        ));
    }
    for line in lines {
        if line == "---" {
            break;
        }
        if let Some(description) = line.strip_prefix("description: ") {
            if !description.is_empty() {
                return Ok(description);
            }
        }
    }
    Err(HostFailure::validation(
        "invalid_embedded_skill",
        format!("embedded skill {} has no description", skill.name),
    ))
}

fn skill_kind_value(kind: HostSkillKind) -> &'static str {
    match kind {
        HostSkillKind::Core => "core",
        HostSkillKind::Domain => "domain",
        HostSkillKind::Workflow => "workflow",
    }
}

fn run_skills(command: HostSkillsCommand) -> std::result::Result<(), HostFailure> {
    match command {
        HostSkillsCommand::Install { scope } => {
            let output = skills_installer::install_embedded_skills(scope)?;
            print_json(&output)
        }
        HostSkillsCommand::List { category, kind } => {
            if category.as_ref().is_some_and(|category| {
                !EMBEDDED_SKILLS
                    .iter()
                    .any(|skill| skill.category == Some(category.as_str()))
            }) {
                return Err(HostFailure::validation(
                    "unknown_skill_category",
                    "the requested host skill category is not embedded",
                ));
            }
            let skills: Vec<_> = EMBEDDED_SKILLS
                .iter()
                .filter(|skill| {
                    category
                        .as_deref()
                        .is_none_or(|category| skill.category == Some(category))
                        && kind.is_none_or(|kind| skill.kind == skill_kind_value(kind))
                })
                .map(|skill| {
                    let files: Vec<_> = std::iter::once("SKILL.md")
                        .chain(skill.references.iter().map(|(path, _)| *path))
                        .collect();
                    Ok(json!({
                        "name": skill.name,
                        "kind": skill.kind,
                        "category": skill.category,
                        "description": embedded_skill_description(skill)?,
                        "contentHash": skills_installer::skill_content_hash(skill),
                        "files": files,
                    }))
                })
                .collect::<std::result::Result<_, HostFailure>>()?;
            print_json(&json!({
                "schemaVersion":1,
                "ok":true,
                "action":"skills",
                "bundleVersion": env!("CARGO_PKG_VERSION"),
                "count": skills.len(),
                "skills": skills,
            }))
        }
        HostSkillsCommand::Read { skill, path } => {
            let skill = EMBEDDED_SKILLS
                .iter()
                .find(|candidate| candidate.name == skill)
                .ok_or_else(|| {
                    HostFailure::validation(
                        "unknown_skill",
                        "the requested skill is not embedded; run `cognia host skills list`",
                    )
                })?;
            let path = path.as_deref().unwrap_or("SKILL.md");
            let content = if path == "SKILL.md" {
                skill.content
            } else {
                skill
                    .references
                    .iter()
                    .find_map(|(candidate, content)| (*candidate == path).then_some(*content))
                    .ok_or_else(|| {
                        HostFailure::validation(
                            "skill_path_forbidden",
                            "the requested path is not in the embedded skill allowlist",
                        )
                    })?
            };
            print!("{content}");
            if !content.ends_with('\n') {
                println!();
            }
            Ok(())
        }
    }
}

fn print_json(value: &Value) -> std::result::Result<(), HostFailure> {
    let output = serde_json::to_string_pretty(value).map_err(|error| {
        HostFailure::new("server", "json_serialization_failed", error.to_string())
    })?;
    println!("{output}");
    Ok(())
}

/// Emit a JSON document, projected through `--query` when one was given.
fn print_projected(document: &Value, query: Option<&str>) -> std::result::Result<(), HostFailure> {
    match query {
        None => print_json(document),
        Some(expression) => {
            let selected = crate::shared::json_path::project(document, expression)
                .map_err(|message| HostFailure::validation("invalid_query", message))?;
            print_json(&selected)
        }
    }
}

/// `--query` only makes sense where JSON is emitted; reject it on the
/// human/table formats up front rather than silently ignoring it.
fn reject_query_unless_json(
    query: Option<&str>,
    json_format: bool,
) -> std::result::Result<(), HostFailure> {
    if query.is_some() && !json_format {
        return Err(HostFailure::validation(
            "select_requires_json",
            "--query can only be used with a JSON output format",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::runtime::{ColorMode, UiFlags};
    use crate::ui::RuntimeUi;
    use rcgen::{CertificateParams, DnType, KeyPair, SanType};
    use std::collections::HashSet;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::mpsc::{self, Receiver};
    use std::sync::Mutex;
    use std::thread::JoinHandle;
    use tempfile::TempDir;

    static TLS_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn doctor_details_render_text_and_structured_storage_summaries() {
        assert_eq!(
            doctor_check_detail(&json!({"detail":"HTTP 200"})),
            "HTTP 200"
        );
        assert_eq!(
            doctor_check_detail(&json!({"detail":{"summary":"10 GiB free"}})),
            "10 GiB free"
        );
        assert_eq!(doctor_check_detail(&json!({"detail":null})), "");
    }

    #[test]
    fn offline_doctor_includes_local_storage_without_contacting_the_host() {
        let directory = tempfile::tempdir().unwrap();
        let blobs = directory.path().join("task-workspaces/blobs");
        fs::create_dir_all(&blobs).unwrap();
        fs::write(blobs.join("fixture"), [0; 23]).unwrap();
        let catalog = load_catalog().unwrap();
        let config = HostConfig {
            server_url: "https://127.0.0.1:1".into(),
            data_dir: Some(directory.path().to_path_buf()),
            ca_cert: None,
            server_bin: None,
        };
        let (checks, terminal) = probe_host_plane(&catalog, &config, true);
        assert!(terminal.is_none());
        let storage = checks
            .iter()
            .find(|check| check["name"] == "storage")
            .unwrap();
        assert_eq!(storage["detail"]["bytesByOwner"]["task-blobs"], 23);
        assert_eq!(storage["detail"]["totalBytes"], 23);
        assert!(storage["detail"]["summary"]
            .as_str()
            .unwrap()
            .contains("task-blobs"));
        assert!(checks.iter().all(|check| check["name"] != "healthz"));
    }

    struct TlsTestServer {
        resolved: ResolvedConfig,
        requests: Receiver<String>,
        handle: JoinHandle<()>,
        /// Ends every `Scripted::Stall` early; dropping the server does too.
        release: mpsc::Sender<()>,
        /// A `cognia-server` stand-in that prints a token (unix only).
        server_bin: Option<PathBuf>,
        _temp_dir: TempDir,
    }

    impl TlsTestServer {
        fn config(&self) -> HostConfig {
            HostConfig {
                server_url: self
                    .resolved
                    .base_url
                    .as_str()
                    .trim_end_matches('/')
                    .to_string(),
                data_dir: Some(self.resolved.data_dir.clone()),
                ca_cert: Some(self.resolved.ca_cert.clone()),
                server_bin: self.server_bin.clone(),
            }
        }

        /// Wait for the server thread, then count the requests it read.
        fn finish(self) -> Vec<String> {
            drop(self.release);
            self.handle.join().expect("TLS server");
            self.requests.try_iter().collect()
        }
    }

    /// What the test server does with one accepted connection.
    enum Scripted {
        /// Answer with this status and JSON body.
        Respond(u16, &'static str),
        /// Read the request, then close after half a status line, so the
        /// client fails while receiving the response.
        DropMidResponse,
        /// Read the request and never answer, until released.
        Stall,
    }

    fn spawn_tls_server(responses: Vec<(u16, &'static str)>) -> TlsTestServer {
        spawn_scripted_tls_server(
            responses
                .into_iter()
                .map(|(status, body)| Scripted::Respond(status, body))
                .collect(),
        )
    }

    /// Serve one connection per script entry. The listener gives up after
    /// two idle seconds, so a test can count requests even when the client
    /// stopped before the script ran out.
    fn spawn_scripted_tls_server(script: Vec<Scripted>) -> TlsTestServer {
        let (cert_pem, key) = localhost_certificate();
        let tls = server_tls(&cert_pem, &key);
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        listener
            .set_nonblocking(true)
            .expect("non-blocking listener");
        let port = listener.local_addr().expect("listener address").port();
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ca_cert = temp_dir.path().join("tls.pem");
        fs::write(&ca_cert, &cert_pem).expect("write CA certificate");
        let server_bin = token_issuer_script(temp_dir.path(), "printf 'test-token\\n'");
        let (request_tx, requests) = mpsc::channel();
        let (release, release_rx) = mpsc::channel::<()>();
        let handle = thread::spawn(move || {
            for entry in script {
                let idle_since = Instant::now();
                let stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            if idle_since.elapsed() > Duration::from_secs(2) {
                                return;
                            }
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => return,
                    }
                };
                // An accepted socket inherits the listener's non-blocking
                // flag on BSD-derived systems.
                stream.set_nonblocking(false).expect("blocking stream");
                stream
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .expect("read timeout");
                let Ok(mut stream) = accept_tls(&tls, stream) else {
                    continue;
                };
                let Ok(request) = read_http_request(&mut stream) else {
                    continue;
                };
                let _ = request_tx.send(request);
                match entry {
                    Scripted::Respond(status, body) => {
                        let reason = match status {
                            200 => "OK",
                            202 => "Accepted",
                            404 => "Not Found",
                            409 => "Conflict",
                            _ => "Error",
                        };
                        let response = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    }
                    Scripted::DropMidResponse => {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Ty");
                        let _ = stream.flush();
                    }
                    Scripted::Stall => {
                        let _ = release_rx.recv_timeout(Duration::from_secs(30));
                    }
                }
            }
        });
        TlsTestServer {
            resolved: ResolvedConfig {
                base_url: Url::parse(&format!("https://localhost:{port}/")).expect("base URL"),
                data_dir: temp_dir.path().to_path_buf(),
                ca_cert,
                server_bin: None,
            },
            requests,
            handle,
            release,
            server_bin,
            _temp_dir: temp_dir,
        }
    }

    /// Write an executable `cognia-server` stand-in whose body is `script`.
    #[cfg(unix)]
    fn token_issuer_script(directory: &Path, script: &str) -> Option<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.join(format!("issuer-{}", Uuid::new_v4()));
        fs::write(&path, format!("#!/bin/sh\n{script}\n")).expect("issuer script");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod issuer");
        Some(path)
    }

    #[cfg(not(unix))]
    fn token_issuer_script(_directory: &Path, _script: &str) -> Option<PathBuf> {
        None
    }

    /// A certificate shaped like the one the Host presents
    /// (`cognia-companion-connectivity/src/tls.rs`): self-signed, valid for
    /// years, no extended key usage. A friendlier fixture hides the refusals
    /// real Hosts run into.
    fn host_certificate(names: Vec<SanType>) -> (String, KeyPair) {
        let mut params = CertificateParams::default();
        params.not_before = rcgen::date_time_ymd(2026, 1, 1);
        params.not_after = rcgen::date_time_ymd(2099, 1, 1);
        params
            .distinguished_name
            .push(DnType::CommonName, "cognia-companion");
        params.subject_alt_names = names;
        let key = KeyPair::generate().expect("key pair");
        let certificate = params.self_signed(&key).expect("certificate");
        (certificate.pem(), key)
    }

    fn localhost_certificate() -> (String, KeyPair) {
        host_certificate(vec![SanType::DnsName(
            "localhost".try_into().expect("DNS name"),
        )])
    }

    fn server_tls(certificate: &str, key: &KeyPair) -> Arc<rustls::ServerConfig> {
        let certificate =
            CertificateDer::from_pem_slice(certificate.as_bytes()).expect("certificate PEM");
        let key = rustls::pki_types::PrivateKeyDer::try_from(key.serialize_der())
            .expect("private key DER");
        Arc::new(
            rustls::ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("protocol versions")
            .with_no_client_auth()
            .with_single_cert(vec![certificate], key)
            .expect("server certificate"),
        )
    }

    type TlsServerStream = rustls::StreamOwned<rustls::ServerConnection, TcpStream>;

    fn accept_tls(
        tls: &Arc<rustls::ServerConfig>,
        mut stream: TcpStream,
    ) -> io::Result<TlsServerStream> {
        let mut session = rustls::ServerConnection::new(tls.clone()).expect("TLS session");
        session.complete_io(&mut stream)?;
        Ok(rustls::StreamOwned::new(session, stream))
    }

    fn read_http_request(stream: &mut impl Read) -> io::Result<String> {
        let mut request = Vec::new();
        let mut buffer = [0_u8; 2048];
        loop {
            let read = stream.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n")
            else {
                continue;
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            if request.len() >= header_end + 4 + content_length {
                break;
            }
        }
        String::from_utf8(request)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    }

    fn catalog() -> HostCatalog {
        load_catalog().expect("catalog")
    }

    #[test]
    fn catalog_rejects_unsupported_versions_instead_of_guessing_compatibility() {
        // The generated companion contract is the only authority: the CLI
        // runs exactly the catalog rendered from it, and nothing else.
        let embedded = catalog();
        assert_eq!(embedded.schema_version, CONTRACT_VERSION);
        assert_eq!(embedded.catalog_hash, CATALOG_HASH);
        assert_eq!(
            shared_contract()
                .expect("embedded contract")
                .schema_version(),
            CONTRACT_VERSION
        );

        let value: Value = serde_json::from_slice(CATALOG_BYTES).expect("embedded JSON");
        for version in [0, CONTRACT_VERSION - 1, CONTRACT_VERSION + 1] {
            let mut changed = value.clone();
            changed["schemaVersion"] = json!(version);
            let bytes = serde_json::to_vec(&changed).expect("serialize catalog");
            let error = parse_catalog(&bytes).expect_err("unsupported version");
            assert_eq!(error.code, "unsupported_catalog");
            assert_eq!(error.exit_code, 2);
            assert_eq!(error.details["catalogSchemaVersion"], version);
            assert_eq!(error.details["contractVersion"], CONTRACT_VERSION);
        }

        let mut stale = value;
        stale["catalogHash"] = json!("0".repeat(64));
        let bytes = serde_json::to_vec(&stale).expect("serialize catalog");
        let error = parse_catalog(&bytes).expect_err("catalog from another contract");
        assert_eq!(error.code, "unsupported_catalog");
        assert_eq!(error.details["contractCatalogHash"], CATALOG_HASH);
    }

    #[test]
    fn embedded_catalog_contains_concrete_commands() {
        let catalog = catalog();
        assert!(catalog.commands.len() > 400);
        assert_eq!(catalog.categories.len(), 9);
        assert!(catalog.resources.len() > catalog.categories.len());
        let command = find_command(&catalog, "session_list").unwrap();
        assert_eq!(command.category, "sessions");
        assert_eq!(command.resource, "session");
        assert!(command.output_typed);
        assert_eq!(command.output_schema_source.as_deref(), Some("contract"));
        assert_eq!(command.output_schema.as_ref().unwrap()["type"], "object");
        assert_eq!(command.input_schema["type"], "object");
    }

    #[test]
    fn server_contract_identity_must_match_the_embedded_catalog() {
        let catalog = catalog();
        validate_server_contract_identity(
            &json!({
                "headlessContract": {
                    "catalogHash": catalog.catalog_hash.clone(),
                    "schemaVersion": catalog.schema_version,
                }
            }),
            &catalog,
        )
        .expect("matching identity");

        let failure = validate_server_contract_identity(
            &json!({"headlessContract":{"catalogHash":"stale","schemaVersion":1}}),
            &catalog,
        )
        .expect_err("stale server must fail doctor");
        assert_eq!(failure.code, "headless_contract_mismatch");
    }

    #[test]
    fn every_category_has_commands_and_an_embedded_skill() {
        let catalog = catalog();
        for category in &catalog.categories {
            assert!(
                catalog
                    .commands
                    .iter()
                    .any(|command| command.category == category.id),
                "empty category: {}",
                category.id
            );
            assert!(
                EMBEDDED_SKILLS
                    .iter()
                    .any(|skill| skill.name == category.skill
                        && skill.category == Some(&category.id)),
                "missing skill: {}",
                category.skill
            );
        }
    }

    #[test]
    fn every_command_resource_exists_in_the_same_category() {
        let catalog = catalog();
        let mut resource_ids = HashSet::new();
        for resource in &catalog.resources {
            assert!(
                resource_ids.insert(&resource.id),
                "duplicate resource: {}",
                resource.id
            );
            assert!(
                catalog
                    .categories
                    .iter()
                    .any(|category| category.id == resource.category),
                "unknown resource category: {}",
                resource.category
            );
            assert!(
                catalog
                    .commands
                    .iter()
                    .any(|command| command.resource == resource.id),
                "empty resource: {}",
                resource.id
            );
        }
        for command in &catalog.commands {
            let resource = catalog
                .resources
                .iter()
                .find(|resource| resource.id == command.resource)
                .unwrap_or_else(|| panic!("missing resource for {}", command.name));
            assert_eq!(resource.category, command.category, "{}", command.name);
        }
    }

    #[test]
    fn embedded_workflow_skills_keep_the_core_safety_contract() {
        let workflows: Vec<_> = EMBEDDED_SKILLS
            .iter()
            .filter(|skill| skill.kind == "workflow")
            .collect();
        assert_eq!(workflows.len(), 6);
        for skill in workflows {
            assert!(
                skill
                    .content
                    .contains("`cognia host skills read cognia-host`"),
                "{}",
                skill.name
            );
            assert!(skill.content.contains("schema"), "{}", skill.name);
            assert!(
                skill.content.contains("Never add `--yes`"),
                "{}",
                skill.name
            );
            assert!(skill.content.contains("idempotency"), "{}", skill.name);
        }
    }

    #[test]
    fn server_url_rejects_remote_and_non_https_origins() {
        assert!(validate_server_url("https://127.0.0.1:27890").is_ok());
        assert!(validate_server_url("http://127.0.0.1:27890").is_err());
        assert!(validate_server_url("https://example.com:27890").is_err());
        assert!(validate_server_url("https://localhost:27890/path").is_err());
    }

    #[test]
    fn generated_schema_accepts_valid_agent_task_comment() {
        let catalog = catalog();
        let command = find_command(&catalog, "agent_task_comment").unwrap();
        assert!(validate_body(
            command,
            &json!({"agentId":"agent-a","taskId":"task-a","text":"hello"})
        )
        .is_ok());
        assert!(validate_body(
            command,
            &json!({"agentId":"agent-a","taskId":"task-a","text":"hello","extra":true})
        )
        .is_err());
    }

    #[test]
    fn output_validation_reports_valid_invalid_and_untyped_results() {
        let catalog = catalog();
        let command = find_command(&catalog, "session_list").unwrap();

        assert_eq!(
            validate_completed_output(command, &json!({"items": [], "total": 1}), false)
                .unwrap()
                .status,
            "valid"
        );
        let invalid =
            validate_completed_output(command, &json!({"items": [], "total": -1}), false).unwrap();
        assert_eq!(invalid.status, "invalid");
        assert!(!invalid.violations.is_empty());
    }

    #[test]
    fn strict_output_validation_rejects_contract_violations() {
        let catalog = catalog();
        let command = find_command(&catalog, "session_list").unwrap();

        let failure = validate_completed_output(command, &json!({}), true).unwrap_err();
        assert_eq!(failure.error_type, "contract");
        assert_eq!(failure.code, "invalid_server_output");
        assert_eq!(failure.exit_code, 6);
        assert!(failure.details["violations"].as_array().unwrap().len() <= 20);
    }

    #[test]
    fn standard_uri_and_date_time_formats_are_enforced() {
        let catalog = catalog();
        let uri_command = find_command(&catalog, "connectors_ws_open").unwrap();
        assert!(validate_body(uri_command, &json!({"url":"wss://localhost/socket"})).is_ok());
        assert!(validate_body(uri_command, &json!({"url":"not a uri"})).is_err());

        let date_command = find_command(&catalog, "plugin_permission_grant").unwrap();
        let base = json!({"pluginId":"plugin","permission":"network","grantedBy":"user"});
        assert!(validate_body(date_command, &base).is_ok());
        let mut invalid = base;
        invalid["expiresAt"] = json!("not a timestamp");
        assert!(validate_body(date_command, &invalid).is_err());
    }

    #[test]
    fn dry_run_redacts_every_scalar_value() {
        let redacted = redact_values(&json!({
            "token":"secret-value",
            "count":42,
            "enabled":true,
            "items":[{"password":"hidden"}]
        }));
        let rendered = redacted.to_string();
        assert!(!rendered.contains("secret-value"));
        assert!(!rendered.contains("hidden"));
        assert!(!rendered.contains("42"));
        assert!(rendered.contains("token"));
    }

    #[test]
    fn structural_commands_reject_explicit_idempotency_keys() {
        let catalog = catalog();
        let command = find_command(&catalog, "session_list").unwrap();
        assert!(resolve_idempotency_key(command, Some(&Uuid::new_v4().to_string())).is_err());
    }

    #[test]
    fn required_commands_generate_uuid_keys() {
        let catalog = catalog();
        let command = catalog
            .commands
            .iter()
            .find(|command| command.idempotency == "required")
            .unwrap();
        let key = resolve_idempotency_key(command, None).unwrap().unwrap();
        assert!(Uuid::parse_str(&key).is_ok());
    }

    #[test]
    fn low_risk_commands_do_not_prompt() {
        let catalog = catalog();
        let command = catalog
            .commands
            .iter()
            .find(|command| command.risk == "low")
            .unwrap();
        let mut ui = RuntimeUi::new(UiFlags {
            color: ColorMode::Never,
            ..UiFlags::default()
        });
        assert!(require_confirmation(command, &mut ui).is_ok());
    }

    #[test]
    fn high_risk_noninteractive_calls_require_confirmation() {
        let catalog = catalog();
        let command = catalog
            .commands
            .iter()
            .find(|command| command.risk == "high")
            .unwrap();
        let mut ui = RuntimeUi::new(UiFlags {
            color: ColorMode::Never,
            ..UiFlags::default()
        });
        let error = require_confirmation(command, &mut ui).unwrap_err();
        assert_eq!(error.error_type, "confirmation");
        assert_eq!(error.exit_code, 4);
    }

    #[test]
    fn skill_reader_uses_an_explicit_allowlist() {
        assert!(run_skills(HostSkillsCommand::Read {
            skill: "cognia-host".into(),
            path: Some("../secret".into()),
        })
        .is_err());
    }

    #[test]
    fn request_body_files_enforce_the_exact_headless_byte_limit() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let valid_path = temp_dir.path().join("valid.json");
        let oversized_path = temp_dir.path().join("oversized.json");
        let mut valid = vec![b' '; MAX_REQUEST_BYTES - 2];
        valid.extend_from_slice(b"{}");
        fs::write(&valid_path, &valid).expect("valid body");
        fs::write(&oversized_path, [valid, vec![b' ']].concat()).expect("oversized body");

        assert_eq!(
            read_data(Some(&format!("@{}", valid_path.display())))
                .expect("body at byte limit")
                .len(),
            MAX_REQUEST_BYTES
        );
        let error = read_data(Some(&format!("@{}", oversized_path.display())))
            .expect_err("oversized request");
        assert_eq!(error.code, "request_body_too_large");
    }

    /// Serve one event connection per script: upgrade, send the frames, then
    /// close. Returns the request path and query of every connection.
    #[allow(clippy::result_large_err)] // the upgrade callback's type is tungstenite's
    fn event_server(
        names: Vec<SanType>,
        connections: Vec<Vec<Value>>,
    ) -> (ResolvedConfig, JoinHandle<Vec<String>>, TempDir) {
        let (certificate, key) = host_certificate(names);
        let tls = server_tls(&certificate, &key);
        let directory = tempfile::tempdir().expect("temp dir");
        let ca_cert = directory.path().join("tls.pem");
        fs::write(&ca_cert, certificate).expect("write certificate");
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let port = listener.local_addr().expect("address").port();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for frames in connections {
                let (stream, _) = listener.accept().expect("connection");
                let stream = accept_tls(&tls, stream).expect("TLS handshake");
                let mut socket = tungstenite::accept_hdr(
                    stream,
                    |request: &tungstenite::handshake::server::Request,
                     response: tungstenite::handshake::server::Response| {
                        requests.push(request.uri().to_string());
                        Ok(response)
                    },
                )
                .expect("WebSocket upgrade");
                for frame in frames {
                    if socket
                        .send(Message::Text(frame.to_string().into()))
                        .is_err()
                    {
                        break;
                    }
                }
                let _ = socket.close(None);
                while socket.read().is_ok() {}
            }
            requests
        });
        let resolved = ResolvedConfig {
            base_url: Url::parse(&format!("https://127.0.0.1:{port}/")).expect("URL"),
            data_dir: directory.path().to_path_buf(),
            ca_cert,
            server_bin: None,
        };
        (resolved, handle, directory)
    }

    fn loopback_names() -> Vec<SanType> {
        vec![SanType::IpAddress("127.0.0.1".parse().expect("address"))]
    }

    /// One connection of the event client, and the lines it printed.
    fn read_events(
        resolved: &ResolvedConfig,
        channels: &[&str],
        max_events: Option<u64>,
        query: Option<&str>,
        progress: &mut EventProgress,
    ) -> (std::result::Result<(), HostFailure>, Vec<Value>) {
        let channels: Vec<String> = channels.iter().map(|name| (*name).to_string()).collect();
        let mut lines = Vec::new();
        let result = stream_events_once(
            resolved,
            "service-token",
            build_tls_config(&resolved.ca_cert).expect("TLS configuration"),
            &channels,
            max_events,
            query,
            &AtomicBool::new(false),
            progress,
            &mut |line| lines.push(serde_json::from_str(line).expect("JSON line")),
        );
        (result, lines)
    }

    fn event(kind: &str, seq: u64) -> Value {
        json!({"type": kind, "seq": seq, "payload": {"n": seq}, "ts_ms": 1})
    }

    #[test]
    fn control_frames_are_not_events() {
        let first = event("claude://message", 41);
        let second = event("claude://message", 42);
        let (resolved, server, _directory) = event_server(
            loopback_names(),
            vec![vec![
                json!({"type": "stream_ready", "cursor": 40}),
                json!({"type": "subscribed", "channels": [], "rejected": []}),
                json!({
                    "type": "event_batch", "channel": "claude://message",
                    "seq_from": 41, "seq_to": 42, "frames": [first, second]
                }),
            ]],
        );
        let mut progress = EventProgress::default();
        let (result, lines) =
            read_events(&resolved, &[], Some(1), Some(".payload.n"), &mut progress);
        result.expect("one event is enough");
        assert_eq!(lines, vec![json!(41)]);
        assert_eq!(progress.cursor, Some(41));
        assert_eq!(progress.emitted, 1);
        server.join().expect("event server");
    }

    #[test]
    fn a_quiet_connection_still_leaves_a_place_to_resume_from() {
        let (resolved, server, _directory) = event_server(
            loopback_names(),
            vec![
                vec![json!({"type": "stream_ready", "cursor": 7})],
                // The Host replays from the cursor, and may repeat it.
                vec![event("a://x", 7), event("a://x", 8)],
            ],
        );
        let mut progress = EventProgress::default();
        let (closed, lines) = read_events(&resolved, &[], None, None, &mut progress);
        let closed = closed.expect_err("the server closed the stream");
        assert!(is_retryable_stream_failure(&closed));
        assert!(lines.is_empty());
        assert!(progress.ready, "the connection had worked");

        let (_, lines) = read_events(&resolved, &[], None, None, &mut progress);
        assert_eq!(lines, vec![event("a://x", 8)]);
        let requests = server.join().expect("event server");
        assert!(!requests[0].contains("since="), "{}", requests[0]);
        assert!(requests[1].contains("since=7"), "{}", requests[1]);
    }

    #[test]
    fn event_filters_are_subscribed_on_the_host() {
        let (resolved, server, _directory) = event_server(
            loopback_names(),
            vec![vec![
                event("fleet://update", 1),
                event("terminal://data", 2),
                event("claude://message", 3),
            ]],
        );
        let (_, lines) = read_events(
            &resolved,
            &["fleet://update", "terminal://*"],
            None,
            None,
            &mut EventProgress::default(),
        );
        assert_eq!(
            lines,
            vec![event("fleet://update", 1), event("terminal://data", 2)]
        );
        let requests = server.join().expect("event server");
        let url = Url::parse(&format!("https://host{}", requests[0])).expect("request URL");
        let channels = url.query_pairs().find(|(name, _)| name == "channels");
        assert_eq!(
            channels.expect("channels parameter").1,
            "fleet://update,terminal://*"
        );
    }

    #[test]
    fn a_refused_event_upgrade_is_not_retried() {
        let refused = refused_event_upgrade(
            400,
            Some(br#"{"code":"invalid_event_subscription","detail":"unknown channel"}"#),
        );
        assert_eq!(refused.code, "invalid_event_subscription");
        assert_eq!(refused.message, "unknown channel");
        assert!(!is_retryable_stream_failure(&refused));
        assert_eq!(refused_event_upgrade(401, None).exit_code, 3);
        assert!(is_retryable_stream_failure(&refused_event_upgrade(
            503, None
        )));
    }

    #[test]
    fn single_events_remain_unchanged() {
        let event = json!({"type": "claude://message", "seq": 5, "payload": {"type": "assistant"}});
        assert_eq!(expand_event_frames(event.clone()).unwrap(), vec![event]);
    }

    #[test]
    fn malformed_event_batches_fail_without_reconnecting() {
        for frame in [
            json!({"type": "event_batch"}),
            json!({"type": "event_batch", "frames": "invalid"}),
        ] {
            let error = expand_event_frames(frame).unwrap_err();
            assert_eq!(error.code, "invalid_event_frame");
            assert!(!is_retryable_stream_failure(&error));
        }
    }

    #[test]
    fn service_tokens_must_be_a_single_non_empty_line() {
        assert_eq!(
            validate_service_token(" token \n".into(), "COGNIA_SERVICE_TOKEN").unwrap(),
            "token"
        );
        assert!(validate_service_token(" \n".into(), "COGNIA_SERVICE_TOKEN").is_err());
        assert!(validate_service_token("one\ntwo".into(), "COGNIA_SERVICE_TOKEN").is_err());
    }

    #[test]
    fn trusted_tls_rpc_sends_auth_body_and_idempotency_headers() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![(200, r#"{"items":[]}"#)]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let key = Uuid::new_v4().to_string();
        let outcome = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "session_list",
            br#"{"limit":10}"#,
            Some(&key),
            RetryPolicy::AnyTransportFailure,
            test_deadline(),
        )
        .expect("RPC response");

        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.body, json!({"items": []}));
        let request = server.requests.recv().expect("captured request");
        assert!(request.starts_with("POST /internal/_rpc/session_list HTTP/1.1"));
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer service-token"));
        assert!(request
            .to_ascii_lowercase()
            .contains(&format!("idempotency-key: {key}").to_ascii_lowercase()));
        let body = request.split_once("\r\n\r\n").expect("request body").1;
        assert_eq!(
            serde_json::from_str::<Value>(body).expect("JSON request body"),
            json!({"limit": 10})
        );
        server.handle.join().expect("TLS server");
    }

    #[test]
    fn accepted_rpc_is_completed_through_the_operation_route() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![
            (202, RUNNING_OPERATION),
            (
                200,
                r#"{"id":"00000000-0000-4000-8000-0000000000aa","done":true,"status":"succeeded","result":{"done":true},"metadata":{"createdAt":1,"updatedAt":2}}"#,
            ),
        ]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let key = Uuid::new_v4().to_string();
        let body = json!({"name": "same-body"});

        let accepted = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "test_command",
            &serde_json::to_vec(&body).expect("body bytes"),
            Some(&key),
            RetryPolicy::AnyTransportFailure,
            test_deadline(),
        )
        .expect("accepted response");
        let completed = poll_operation_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            OPERATION_ID,
            test_deadline(),
        )
        .expect("completed operation");

        assert_eq!(accepted.status, 202);
        assert_eq!(accepted.body["id"], OPERATION_ID);
        assert_eq!(completed.status, 200);
        assert_eq!(completed.body, json!({"done": true}));
        let first = server.requests.recv().expect("first request");
        let second = server.requests.recv().expect("operation poll");
        assert!(first.starts_with("POST /internal/_rpc/test_command HTTP/1.1"));
        assert!(second.starts_with(&format!("GET /internal/operations/{OPERATION_ID} HTTP/1.1")));
        server.handle.join().expect("TLS server");
    }

    #[test]
    fn server_json_errors_are_normalized_without_transport_retries() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![(
            409,
            r#"{"code":"idempotency_conflict","message":"body mismatch"}"#,
        )]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let error = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "test_command",
            b"{}",
            Some(&Uuid::new_v4().to_string()),
            RetryPolicy::AnyTransportFailure,
            test_deadline(),
        )
        .expect_err("server rejection");

        assert_eq!(error.error_type, "server");
        assert_eq!(error.code, "idempotency_conflict");
        assert_eq!(error.message, "body mismatch");
        assert_eq!(error.http_status, Some(409));
        assert!(!error.retryable);
        assert!(server.requests.recv().is_ok());
        server.handle.join().expect("TLS server");
    }

    #[test]
    fn tls_hostname_mismatch_is_a_transport_failure() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut server = spawn_tls_server(vec![(200, r#"{}"#), (200, r#"{}"#), (200, r#"{}"#)]);
        let port = server.resolved.base_url.port().expect("port");
        server.resolved.base_url =
            Url::parse(&format!("https://127.0.0.1:{port}/")).expect("mismatched URL");
        let agent = build_agent(&server.resolved).expect("TLS agent");
        let error = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "test_command",
            b"{}",
            None,
            RetryPolicy::AnyTransportFailure,
            test_deadline(),
        )
        .expect_err("hostname mismatch");
        assert!(
            error.details["cause"]
                .as_str()
                .is_some_and(|cause| cause.contains("certificate")),
            "{}",
            error.details
        );

        assert_eq!(error.error_type, "transport");
        assert_eq!(error.code, "rpc_transport_failed");
        server.handle.join().expect("TLS server");
    }

    #[test]
    fn untrusted_ca_is_a_transport_failure() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![(200, r#"{}"#), (200, r#"{}"#), (200, r#"{}"#)]);
        let (wrong_ca, _) = localhost_certificate();
        fs::write(&server.resolved.ca_cert, wrong_ca).expect("wrong CA");
        let agent = build_agent(&server.resolved).expect("TLS agent");
        let error = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "test_command",
            b"{}",
            None,
            RetryPolicy::AnyTransportFailure,
            test_deadline(),
        )
        .expect_err("untrusted CA");

        assert_eq!(error.error_type, "transport");
        assert_eq!(error.code, "rpc_transport_failed");
        server.handle.join().expect("TLS server");
    }

    #[test]
    fn only_transport_stream_failures_earn_reconnects() {
        let transport = HostFailure::transport("event_connect_failed", "refused");
        assert!(is_retryable_stream_failure(&transport));
        for failure in [
            HostFailure::new("resync", "resync_required", "cursor outside retention"),
            HostFailure::new("server", "invalid_event_frame", "bad JSON"),
            HostFailure::configuration("signal_handler_failed", "no handler"),
            HostFailure::authentication("invalid_service_token", "expired"),
        ] {
            assert!(
                !is_retryable_stream_failure(&failure),
                "{} must surface immediately",
                failure.code
            );
        }
    }

    fn catalog_with(names: &[&str]) -> HostCatalog {
        HostCatalog {
            schema_version: 1,
            catalog_hash: "0".repeat(64),
            categories: vec![HostCatalogCategory {
                id: "system".into(),
                title: "System".into(),
                description: String::new(),
                skill: "system.md".into(),
            }],
            resources: vec![HostCatalogResource {
                id: "host".into(),
                title: "Host".into(),
                category: "system".into(),
            }],
            commands: names
                .iter()
                .map(|name| HostCatalogCommand {
                    name: (*name).to_string(),
                    category: "system".into(),
                    resource: "host".into(),
                    target: "host-admin".into(),
                    operation: "read".into(),
                    capability: "host.read".into(),
                    risk: "low".into(),
                    approval: "none".into(),
                    idempotency: "none".into(),
                    summary: String::new(),
                    description: String::new(),
                    input_schema_source: "test".into(),
                    input_schema: json!({"type": "object"}),
                    output_schema_source: None,
                    output_schema: None,
                    output_typed: false,
                })
                .collect(),
        }
    }

    #[test]
    fn edit_distance_counts_substitutions_inserts_and_deletes() {
        assert_eq!(edit_distance("session_list", "session_list"), 0);
        assert_eq!(edit_distance("session_lst", "session_list"), 1);
        assert_eq!(edit_distance("session_lsit", "session_list"), 2);
        assert_eq!(edit_distance("abc", "def"), 3);
    }

    #[test]
    fn find_command_suggests_close_typo_matches() {
        let catalog = catalog_with(&[
            "session_list",
            "session_get",
            "host_capabilities",
            "workspace_scan",
        ]);
        // A one-character deletion no longer satisfies substring matching
        // for short names — edit distance should still surface the intent.
        let error = find_command(&catalog, "sessiion_list").expect_err("typo");
        assert_eq!(error.code, "unknown_command");
        let suggestions = error.details["suggestions"]
            .as_array()
            .expect("suggestions array");
        assert!(
            suggestions
                .iter()
                .any(|entry| entry.as_str() == Some("session_list")),
            "expected session_list in {suggestions:?}"
        );
        assert!(suggestions.len() <= 5);
    }

    #[test]
    fn build_request_body_merges_string_and_json_fields() {
        let (body, bytes) = build_request_body(
            None,
            &["title=hello".to_string()],
            &["count=3".to_string(), "enabled=true".to_string()],
        )
        .expect("merged body");
        assert_eq!(body, json!({"title": "hello", "count": 3, "enabled": true}));
        assert_eq!(bytes, serde_json::to_vec(&body).unwrap());
    }

    #[test]
    fn build_request_body_rejects_bad_field_shapes() {
        for (fields, code) in [
            (vec!["no-equals".to_string()], "invalid_field_syntax"),
            (vec!["=empty-key".to_string()], "invalid_field_syntax"),
        ] {
            let error = build_request_body(None, &fields, &[]).expect_err("rejected");
            assert_eq!(error.code, code, "fields {fields:?}");
        }
        let error = build_request_body(None, &["a=1".to_string(), "a=2".to_string()], &[])
            .expect_err("duplicate");
        assert_eq!(error.code, "duplicate_field_key");
        let error =
            build_request_body(None, &[], &["n=not-json".to_string()]).expect_err("bad json");
        assert_eq!(error.code, "invalid_field_json");
        let error = build_request_body(Some("[1,2]"), &["a=b".to_string()], &[])
            .expect_err("non-object body");
        assert_eq!(error.code, "fields_require_object_body");
    }

    #[test]
    fn build_request_body_merges_fields_into_data_object() {
        // `run_call` relies on this when `--data` and field flags are
        // combined programmatically (clap blocks it at the CLI).
        let (body, _) =
            build_request_body(Some(r#"{"keep": true}"#), &["extra=x".to_string()], &[])
                .expect("merged");
        assert_eq!(body, json!({"keep": true, "extra": "x"}));
    }

    fn command_with_schemas(name: &str, input: Value, output: Value) -> HostCatalogCommand {
        HostCatalogCommand {
            name: name.to_string(),
            category: "system".into(),
            resource: "host".into(),
            target: "execution".into(),
            operation: "read".into(),
            capability: "host.read".into(),
            risk: "low".into(),
            approval: "none".into(),
            idempotency: "none".into(),
            summary: String::new(),
            description: String::new(),
            input_schema_source: "test".into(),
            input_schema: input,
            output_schema_source: Some("test".into()),
            output_schema: Some(output),
            output_typed: true,
        }
    }

    #[test]
    fn pagination_plan_detects_page_token_and_cursor_conventions() {
        let page_token = command_with_schemas(
            "session_list",
            json!({"type": "object", "properties": {"pageToken": {"type": "string"}}}),
            json!({"type": "object", "properties": {
                "items": {"type": "array"},
                "nextPageToken": {"type": "string"},
            }}),
        );
        let plan = pagination_plan(&page_token)
            .expect("plan")
            .expect("supported");
        assert_eq!(plan.request_field, "pageToken");
        assert_eq!(plan.continuation_field, "nextPageToken");
        assert_eq!(plan.list_field, "items");

        let cursor = command_with_schemas(
            "session_timeline",
            json!({"type": "object", "properties": {"cursor": {"type": "string"}}}),
            json!({"type": "object", "properties": {
                "items": {"type": "array"},
                "nextCursor": {"type": "string"},
                "hasMore": {"type": "boolean"},
            }}),
        );
        let plan = pagination_plan(&cursor).expect("plan").expect("supported");
        assert_eq!(plan.request_field, "cursor");
        assert_eq!(plan.continuation_field, "nextCursor");
    }

    #[test]
    fn pagination_plan_reads_the_page_branch_of_a_union_result() {
        let input = json!({"type": "object", "properties": {"pageToken": {"type": "string"}}});
        let refused = json!({"type": "object", "properties": {"ok": {"const": false}, "code": {}}});
        let page = json!({"type": "object", "properties": {
            "folders": {"$ref": "#/$defs/Folders"},
            "nextPageToken": {"type": "string"},
        }});
        let folders = json!({"type": "array"});
        for keyword in ["oneOf", "anyOf"] {
            let command = command_with_schemas(
                "files_library_folder_list",
                input.clone(),
                json!({
                    keyword: [refused, {"$ref": "#/$defs/Page"}],
                    "$defs": {"Page": page, "Folders": folders},
                }),
            );
            let plan = pagination_plan(&command).expect("plan").expect(keyword);
            assert_eq!(plan.continuation_field, "nextPageToken");
            assert_eq!(plan.list_field, "folders");
        }
        // Two branches that both page leave no way to tell which answered.
        let unclear = command_with_schemas(
            "files_library_folder_list",
            input,
            json!({"oneOf": [page, page], "$defs": {"Folders": folders}}),
        );
        assert!(pagination_plan(&unclear).expect("plan").is_none());

        let catalog = catalog();
        for (name, list_field) in [
            ("files_library_list", "items"),
            ("files_library_folder_list", "folders"),
            ("files_library_collection_list", "items"),
            ("memory_list", "items"),
            ("workflow_run_list", "items"),
        ] {
            let command = find_command(&catalog, name).expect(name);
            let plan = pagination_plan(command).expect(name).expect(name);
            assert_eq!(plan.list_field, list_field, "{name}");
        }
    }

    #[test]
    fn pagination_plan_returns_none_without_a_followable_pair() {
        // Token on the request but nothing to continue from in the response.
        let one_sided = command_with_schemas(
            "memory_list",
            json!({"type": "object", "properties": {"pageToken": {"type": "string"}}}),
            json!({"type": "object", "properties": {"items": {"type": "array"}}}),
        );
        assert!(pagination_plan(&one_sided).expect("plan").is_none());
        // No token fields at all.
        let plain = command_with_schemas(
            "host_ping",
            json!({"type": "object", "properties": {}}),
            json!({"type": "object", "properties": {"ok": {"type": "boolean"}}}),
        );
        assert!(pagination_plan(&plain).expect("plan").is_none());
    }

    #[test]
    fn pagination_plan_errors_when_the_list_field_is_ambiguous() {
        let ambiguous = command_with_schemas(
            "environment_catalog_list",
            json!({"type": "object", "properties": {"pageToken": {"type": "string"}}}),
            json!({"type": "object", "properties": {
                "egressPresets": {"type": "array"},
                "rejected": {"type": "array"},
                "nextPageToken": {"type": "string"},
            }}),
        );
        let error = pagination_plan(&ambiguous).expect_err("ambiguous");
        assert_eq!(error.code, "pagination_ambiguous_list");
    }

    #[test]
    fn merge_page_concatenates_the_list_field_and_keeps_latest_scalars() {
        let plan = PaginationPlan {
            request_field: "pageToken",
            continuation_field: "nextPageToken",
            list_field: "items".to_string(),
        };
        let mut acc = json!({"items": [1, 2], "nextPageToken": "t1", "total": 5});
        merge_page(
            &mut acc,
            &json!({"items": [3, 4], "nextPageToken": "t2", "total": 5}),
            &plan,
        )
        .expect("merge");
        assert_eq!(acc["items"], json!([1, 2, 3, 4]));
        assert_eq!(acc["nextPageToken"], json!("t2"));

        // A non-object page aborts rather than silently dropping data.
        let error = merge_page(&mut acc, &json!([1]), &plan).expect_err("non-object");
        assert_eq!(error.code, "pagination_non_object_page");
    }

    #[test]
    fn canonical_operation_values_are_preserved() {
        for value in [json!(null), json!(false), json!("hello"), json!([1])] {
            let outcome = parse_operation_response(HttpOutcome {
                status: 200,
                body: json!({"id":"op", "done":true,"status":"succeeded","result":value}),
            })
            .expect("canonical result");
            assert_eq!(outcome.body, value);
        }
        let cancelled = parse_operation_response(HttpOutcome {
            status: 200,
            body: json!({"id":"op","done":true,"status":"cancelled"}),
        })
        .expect_err("cancelled must fail");
        assert_eq!(cancelled.code, "operation_cancelled");
    }

    fn test_deadline() -> Instant {
        Instant::now() + Duration::from_secs(20)
    }

    fn quiet_ui() -> RuntimeUi {
        RuntimeUi::new(UiFlags {
            color: ColorMode::Never,
            ..UiFlags::default()
        })
    }

    /// `run_call` against a test server, everything else at its default.
    fn call_test_server(
        server: &TlsTestServer,
        name: &str,
        data: &str,
        paginate: bool,
        timeout_seconds: u64,
        query: Option<&str>,
    ) -> std::result::Result<(), HostFailure> {
        run_call(
            &catalog(),
            &server.config(),
            name,
            Some(data),
            &[],
            &[],
            None,
            false,
            false,
            paginate,
            false,
            timeout_seconds,
            HostCallFormat::Json,
            query,
            &mut quiet_ui(),
        )
    }

    const CLAIM_BODY: &str = r#"{"kind":"job","id":"job-1","consumer":"cli"}"#;

    #[test]
    fn offline_flag_checks_run_before_any_request_is_sent() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![(200, r#"{"claimed":true}"#), (200, "{}")]);
        let catalog = catalog();
        let command = find_command(&catalog, "background_job_claim_delivery").unwrap();
        assert_eq!(command.operation, "write");
        assert!(pagination_plan(command).unwrap().is_none());

        // A write that cannot paginate used to be sent, run, and only then
        // refused for --paginate.
        let failure = call_test_server(
            &server,
            "background_job_claim_delivery",
            CLAIM_BODY,
            true,
            5,
            None,
        )
        .expect_err("--paginate is unsupported");
        assert_eq!(failure.code, "pagination_unsupported");
        assert_eq!(failure.exit_code, 2);

        let failure = call_test_server(
            &server,
            "background_job_claim_delivery",
            CLAIM_BODY,
            false,
            5,
            Some(".data["),
        )
        .expect_err("malformed --query");
        assert_eq!(failure.code, "invalid_query");
        assert_eq!(failure.exit_code, 2);

        assert!(
            server.finish().is_empty(),
            "a flag refused offline must not reach the server"
        );
    }

    #[test]
    fn a_query_that_misses_after_the_call_ran_says_the_call_ran() {
        let document = json!({"ok": true, "data": {"id": "x"}});
        let failure = print_call_output(
            &document,
            Some(".data.missing"),
            "completed",
            Some("operation-1"),
            Some("key-1"),
        )
        .expect_err("no match");
        assert_eq!(failure.code, "query_no_match");
        assert_eq!(failure.details["state"], "completed");
        assert_eq!(failure.details["operationId"], "operation-1");
        assert_eq!(failure.details["idempotencyKey"], "key-1");
        assert!(failure.message.contains("re-read state"));
        print_call_output(&document, Some(".data.id"), "completed", None, None)
            .expect("a matching query prints");
    }

    #[test]
    fn request_limit_matches_the_internal_router_limit() {
        assert_eq!(MAX_REQUEST_BYTES, 16 * 1024 * 1024);
        let source = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../cognia-companion/src/server.rs"),
        )
        .expect("companion server source");
        assert!(
            source.contains("const INTERNAL_BODY_LIMIT_BYTES: usize = 16 * 1024 * 1024;"),
            "the internal router limit changed; update MAX_REQUEST_BYTES to match"
        );
        assert!(source.contains("RequestBodyLimitLayer::new(INTERNAL_BODY_LIMIT_BYTES)"));
    }

    #[test]
    fn agent_sized_bodies_pass_every_local_body_source() {
        // 1 MiB of context: over the old 64 KiB local cap, well inside the
        // 16 MiB the internal router accepts.
        let text = "x".repeat(1024 * 1024);
        let data = json!({ "text": text }).to_string();
        let (_, bytes) = build_request_body(Some(&data), &[], &[]).expect("--data literal");
        assert_eq!(bytes, data.as_bytes());

        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("body.json");
        fs::write(&path, &data).expect("body file");
        let (_, bytes) = build_request_body(Some(&format!("@{}", path.display())), &[], &[])
            .expect("--data @file");
        assert_eq!(bytes.len(), data.len());

        let (_, bytes) =
            build_request_body(None, &[format!("text={text}")], &[]).expect("-f field");
        assert!(bytes.len() > 1024 * 1024);

        let error = encode_request_body(&json!({ "text": "x".repeat(MAX_REQUEST_BYTES) }))
            .expect_err("over the limit");
        assert_eq!(error.code, "request_body_too_large");
    }

    #[cfg(unix)]
    #[test]
    fn timeout_seconds_bounds_a_call_to_a_stalled_server() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_scripted_tls_server(vec![Scripted::Stall]);
        let started = Instant::now();
        let failure = call_test_server(&server, "session_list", "{}", false, 1, None)
            .expect_err("stalled call");
        let elapsed = started.elapsed();
        assert_eq!(failure.error_type, "timeout");
        assert_eq!(failure.code, "call_timeout");
        assert_eq!(failure.exit_code, 5);
        assert_eq!(failure.details["requestMayHaveBeenSent"], true);
        assert!(
            elapsed < Duration::from_secs(4),
            "a 1 s budget took {elapsed:?}"
        );
        assert_eq!(server.finish().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn token_issuance_is_bounded_by_the_call_deadline() {
        let directory = tempfile::tempdir().expect("temp dir");
        let resolved = |script: &str| ResolvedConfig {
            base_url: Url::parse("https://127.0.0.1:1/").expect("URL"),
            data_dir: directory.path().to_path_buf(),
            ca_cert: directory.path().join("tls.pem"),
            server_bin: token_issuer_script(directory.path(), script),
        };

        let started = Instant::now();
        let failure = issue_service_token(
            &resolved("exec sleep 30"),
            Instant::now() + Duration::from_millis(300),
        )
        .expect_err("stuck issuer");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(failure.code, "call_timeout");
        assert_eq!(failure.exit_code, 5);
        assert_eq!(failure.details["phase"], "issuing a service token");
        assert_eq!(failure.details["requestMayHaveBeenSent"], false);
        assert!(failure.retryable);

        assert_eq!(
            issue_service_token(&resolved("printf 'issued-token\\n'"), test_deadline())
                .expect("issued token"),
            "issued-token"
        );
        assert_eq!(
            issue_service_token(&resolved("exit 3"), test_deadline())
                .expect_err("failing issuer")
                .code,
            "token_issuance_failed"
        );
    }

    #[test]
    fn only_errors_raised_before_sending_prove_a_request_unsent() {
        use ureq::Timeout;
        for error in [
            ureq::Error::HostNotFound,
            ureq::Error::ConnectionFailed,
            ureq::Error::Timeout(Timeout::Resolve),
            ureq::Error::Timeout(Timeout::Connect),
            ureq::Error::Io(io::Error::from(io::ErrorKind::ConnectionRefused)),
            ureq::Error::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
            )),
        ] {
            assert!(request_provably_unsent(&error), "{error}");
        }
        for error in [
            ureq::Error::Timeout(Timeout::Global),
            ureq::Error::Timeout(Timeout::PerCall),
            ureq::Error::Timeout(Timeout::SendRequest),
            ureq::Error::Timeout(Timeout::SendBody),
            ureq::Error::Timeout(Timeout::RecvResponse),
            ureq::Error::Timeout(Timeout::RecvBody),
            ureq::Error::Io(io::Error::from(io::ErrorKind::ConnectionReset)),
            ureq::Error::Io(io::Error::from(io::ErrorKind::BrokenPipe)),
            ureq::Error::Io(io::Error::from(io::ErrorKind::UnexpectedEof)),
            ureq::Error::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                rustls::Error::DecryptError,
            )),
            ureq::Error::BodyExceedsLimit(1),
            ureq::Error::RedirectFailed,
        ] {
            assert!(!request_provably_unsent(&error), "{error}");
        }
    }

    #[test]
    fn idempotency_declarations_map_to_retry_policies() {
        let catalog = catalog();
        assert!(catalog
            .commands
            .iter()
            .any(|command| command.idempotency == "forbidden"));
        for command in &catalog.commands {
            let expected = match command.idempotency.as_str() {
                "required" | "structural" => RetryPolicy::AnyTransportFailure,
                _ => RetryPolicy::UnsentOnly,
            };
            assert_eq!(
                RetryPolicy::for_command(command),
                expected,
                "{}",
                command.name
            );
        }
        let mut unknown = command_with_schemas("future_command", json!({}), json!({}));
        unknown.idempotency = "a-future-declaration".into();
        assert_eq!(RetryPolicy::for_command(&unknown), RetryPolicy::UnsentOnly);
    }

    #[test]
    fn forbidden_commands_are_sent_once_when_the_response_is_lost() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_scripted_tls_server(vec![
            Scripted::DropMidResponse,
            Scripted::DropMidResponse,
            Scripted::DropMidResponse,
        ]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let catalog = catalog();
        let command = find_command(&catalog, "sandbox_preview_create").unwrap();
        assert_eq!(command.idempotency, "forbidden");
        let failure = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "sandbox_preview_create",
            b"{}",
            None,
            RetryPolicy::for_command(command),
            test_deadline(),
        )
        .expect_err("lost response");

        assert_eq!(failure.error_type, "transport");
        assert_eq!(failure.code, "rpc_transport_failed");
        assert!(!failure.retryable, "the effect may already have happened");
        assert_eq!(failure.details["attempts"], 1);
        assert_eq!(failure.details["requestMayHaveBeenSent"], true);
        let requests = server.finish();
        assert_eq!(
            requests.len(),
            1,
            "a forbidden command must not be replayed"
        );
        assert!(requests[0].starts_with("POST /internal/_rpc/sandbox_preview_create HTTP/1.1"));
        assert!(!requests[0].to_ascii_lowercase().contains("idempotency-key"));
    }

    #[test]
    fn keyed_commands_still_retry_a_lost_response() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_scripted_tls_server(vec![
            Scripted::DropMidResponse,
            Scripted::DropMidResponse,
            Scripted::DropMidResponse,
        ]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let catalog = catalog();
        let command = find_command(&catalog, "background_job_claim_delivery").unwrap();
        assert_eq!(command.idempotency, "required");
        let key = Uuid::new_v4().to_string();
        let failure = post_rpc_with_retry(
            &agent,
            &server.resolved,
            "service-token",
            "background_job_claim_delivery",
            CLAIM_BODY.as_bytes(),
            Some(&key),
            RetryPolicy::for_command(command),
            test_deadline(),
        )
        .expect_err("lost responses");

        assert_eq!(failure.code, "rpc_transport_failed");
        assert!(failure.retryable);
        assert_eq!(failure.details["attempts"], 3);
        let requests = server.finish();
        assert_eq!(requests.len(), 3);
        for request in requests {
            assert!(request
                .to_ascii_lowercase()
                .contains(&format!("idempotency-key: {key}").to_ascii_lowercase()));
        }
    }

    #[test]
    fn forbidden_commands_retry_a_refused_connection() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
            listener.local_addr().expect("address").port()
        };
        let directory = tempfile::tempdir().expect("temp dir");
        let ca_cert = directory.path().join("tls.pem");
        fs::write(&ca_cert, localhost_certificate().0).expect("CA certificate");
        let resolved = ResolvedConfig {
            base_url: Url::parse(&format!("https://127.0.0.1:{port}/")).expect("URL"),
            data_dir: directory.path().to_path_buf(),
            ca_cert,
            server_bin: None,
        };
        let agent = build_agent(&resolved).expect("TLS agent");
        let failure = post_rpc_with_retry(
            &agent,
            &resolved,
            "service-token",
            "sandbox_preview_create",
            b"{}",
            None,
            RetryPolicy::UnsentOnly,
            test_deadline(),
        )
        .expect_err("refused connection");

        assert_eq!(failure.code, "rpc_transport_failed");
        assert!(failure.retryable);
        assert_eq!(failure.details["attempts"], 3);
        assert_eq!(failure.details["requestMayHaveBeenSent"], false);
    }

    #[cfg(unix)]
    #[test]
    fn a_202_without_the_operation_id_is_refused_instead_of_replayed() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // The pre-ADR-0175 `operationId` key is not the Operation document's
        // `id`; neither a structural nor a forbidden command may be sent
        // again to wait for an operation it cannot name.
        for name in ["session_list", "person_agent_policy_get"] {
            let server = spawn_tls_server(vec![
                (
                    202,
                    r#"{"operationId":"00000000-0000-4000-8000-0000000000aa","status":"running"}"#,
                ),
                (200, "{}"),
            ]);
            let failure = call_test_server(&server, name, "{}", false, 5, None)
                .expect_err("unnamed operation");
            assert_eq!(failure.code, "missing_operation_id", "{name}");
            assert_eq!(failure.exit_code, 6);
            assert_eq!(
                server.finish().len(),
                1,
                "{name}: the POST must not be replayed"
            );
        }
    }

    #[test]
    fn operation_answers_must_carry_a_boolean_done() {
        for body in [
            // The pre-ADR-0175 receipt shape, answered by older hosts.
            json!({"operationId": "op", "status": "succeeded", "receipt": {"result": {"ok": true}}}),
            json!({"id": "op", "status": "running"}),
            json!({"id": "op", "done": "true", "status": "succeeded", "result": {}}),
        ] {
            let failure = parse_operation_response(HttpOutcome { status: 200, body })
                .expect_err("not an Operation document");
            assert_eq!(failure.code, "invalid_operation_response");
            assert_eq!(failure.exit_code, 6);
        }
        let running = parse_operation_response(HttpOutcome {
            status: 200,
            body: serde_json::from_str(RUNNING_OPERATION).expect("operation JSON"),
        })
        .expect("running operation");
        assert_eq!(running.status, 202);
        let failed = parse_operation_response(HttpOutcome {
            status: 200,
            body: json!({
                "id": "op",
                "done": true,
                "status": "failed",
                "error": {"status": 409, "code": "conflict", "detail": "already exists"},
            }),
        })
        .expect_err("failed operation");
        assert_eq!(failed.code, "conflict");
        assert_eq!(failed.http_status, Some(409));
        assert_eq!(failed.exit_code, 6);
    }

    const OPERATION_ID: &str = "00000000-0000-4000-8000-0000000000aa";
    const RUNNING_OPERATION: &str = r#"{"id":"00000000-0000-4000-8000-0000000000aa","done":false,"status":"running","metadata":{"createdAt":1,"updatedAt":1}}"#;

    #[test]
    fn operation_reports_accepted_while_running_and_completed_once_done() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![
            (200, RUNNING_OPERATION),
            (
                200,
                r#"{"id":"00000000-0000-4000-8000-0000000000aa","done":true,"status":"succeeded","result":{"items":[],"total":0},"metadata":{"createdAt":1,"updatedAt":2}}"#,
            ),
        ]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let catalog = catalog();
        let command = find_command(&catalog, "session_list").unwrap();
        let read = || {
            follow_operation(
                &agent,
                &server.resolved,
                "service-token",
                OPERATION_ID,
                Some(command),
                false,
                false,
                test_deadline(),
                HostCallFormat::Json,
            )
        };

        let (state, accepted) = read().expect("running operation");
        assert_eq!(state, "accepted");
        assert_eq!(accepted["schemaVersion"], 1);
        assert_eq!(accepted["ok"], true);
        assert_eq!(accepted["action"], "operation");
        assert_eq!(accepted["rpcCommand"], "session_list");
        assert_eq!(accepted["state"], "accepted");
        assert_eq!(accepted["data"]["status"], "running");
        assert_eq!(accepted["meta"]["operationId"], OPERATION_ID);
        assert_eq!(accepted["meta"]["resource"], "session");
        assert!(accepted["meta"]["outputValidation"].is_null());

        let (state, completed) = read().expect("completed operation");
        assert_eq!(state, "completed");
        assert_eq!(completed["state"], "completed");
        assert_eq!(completed["data"], json!({"items": [], "total": 0}));
        assert_eq!(completed["meta"]["outputValidation"]["status"], "valid");
        assert_eq!(completed["meta"]["operationId"], OPERATION_ID);

        let requests = server.finish();
        assert_eq!(requests.len(), 2);
        for request in requests {
            assert!(
                request.starts_with(&format!("GET /internal/operations/{OPERATION_ID} HTTP/1.1"))
            );
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer service-token"));
        }
    }

    #[test]
    fn operation_wait_polls_until_terminal_in_the_call_shape() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let done = r#"{"id":"00000000-0000-4000-8000-0000000000aa","done":true,"status":"succeeded","result":{"done":true},"metadata":{"createdAt":1,"updatedAt":3}}"#;
        let server = spawn_tls_server(vec![
            (200, RUNNING_OPERATION),
            (200, RUNNING_OPERATION),
            (200, done),
            (200, done),
        ]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let follow = |format| {
            follow_operation(
                &agent,
                &server.resolved,
                "service-token",
                OPERATION_ID,
                None,
                true,
                false,
                test_deadline(),
                format,
            )
        };

        let (state, document) = follow(HostCallFormat::Json).expect("completed operation");
        assert_eq!(state, "completed");
        assert_eq!(document["action"], "operation");
        assert_eq!(document["state"], "completed");
        assert_eq!(document["data"], json!({"done": true}));
        // Without --rpc-command the envelope keeps its shape with nulls.
        assert!(document["rpcCommand"].is_null());
        assert!(document["meta"]["category"].is_null());
        assert!(document["meta"]["outputValidation"].is_null());
        assert_eq!(document["meta"]["operationId"], OPERATION_ID);

        let (_, raw) = follow(HostCallFormat::Raw).expect("raw result");
        assert_eq!(raw, json!({"done": true}));
        assert_eq!(server.finish().len(), 4);
    }

    #[test]
    fn operation_wait_stops_at_the_timeout_in_the_resumable_shape() {
        let _guard = TLS_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let server = spawn_tls_server(vec![(200, RUNNING_OPERATION); 10]);
        let agent = build_agent(&server.resolved).expect("trusted TLS agent");
        let started = Instant::now();
        let failure = follow_operation(
            &agent,
            &server.resolved,
            "service-token",
            OPERATION_ID,
            None,
            true,
            false,
            Instant::now() + Duration::from_millis(700),
            HostCallFormat::Json,
        )
        .expect_err("still running");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(failure.code, "operation_timeout");
        assert_eq!(failure.exit_code, 5);
        assert_eq!(failure.details["operationId"], OPERATION_ID);
        server.finish();
    }

    #[test]
    fn the_core_skill_explains_how_to_resume_a_no_wait_call() {
        assert!(HOST_SKILL.contains("--no-wait"));
        assert!(HOST_SKILL.contains("cognia host operation <operation-id>"));
        assert!(HOST_OUTPUT_REFERENCE.contains("action: operation"));
        assert!(!HOST_SKILL.contains("waits by replaying"));
    }

    #[test]
    fn operation_inputs_are_validated_before_any_network_work() {
        let catalog = catalog();
        let config = HostConfig {
            server_url: "https://127.0.0.1:1".into(),
            data_dir: None,
            ca_cert: None,
            server_bin: None,
        };
        let run = |id: &str, command: Option<&str>, strict: bool, query: Option<&str>| {
            run_operation(
                &catalog,
                &config,
                id,
                command,
                false,
                strict,
                5,
                HostCallFormat::Json,
                query,
            )
            .expect_err("refused offline")
        };
        let failure = run("not-a-uuid", None, false, None);
        assert_eq!(failure.code, "invalid_operation_id");
        assert_eq!(failure.exit_code, 2);
        assert_eq!(
            run(OPERATION_ID, Some("no_such_command"), false, None).code,
            "unknown_command"
        );
        assert_eq!(
            run(OPERATION_ID, None, true, None).code,
            "strict_output_requires_command"
        );
        assert_eq!(
            run(OPERATION_ID, None, false, Some(".data[")).code,
            "invalid_query"
        );
    }
}
