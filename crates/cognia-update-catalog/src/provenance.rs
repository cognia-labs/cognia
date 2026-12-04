//! Whether an image was built by Cognia's release workflow from the commit
//! its release names (ADR-0265 §2).
//!
//! BuildKit attaches SLSA provenance to every image `.github/workflows/images.yml`
//! pushes, inside the image index the signed catalog pins. The signer reads it
//! before signing (`scripts/release/image-admission.mjs`) and a Compose host's
//! deploy agent before pulling; both apply this rule, pinned to one fixture,
//! `test-fixtures/updates/provenance-statement.json`. A statement admits a
//! release when:
//!
//! - it is about the platform manifest being installed;
//! - its builder is a GitHub Actions run of the release repository;
//! - the build names the release workflow, an event other than a pull
//!   request, and the release's commit (labels the workflow sets on the
//!   build, which BuildKit records with its arguments);
//! - BuildKit's own VCS record, when there is one, agrees.
//!
//! The statement is not signed separately: the catalog signs the index digest
//! that contains it, so it cannot be swapped without changing what was signed.
//! What this adds is that the digest the signer pinned really is the release
//! workflow's build of that commit, not a hand-built or forked image.

use std::fmt;

use serde_json::Value;

/// The repository whose workflow builds releases.
pub const RELEASE_REPOSITORY: &str = "cognia-labs/cognia-next";
/// The workflow that builds and pushes release images.
pub const RELEASE_WORKFLOW: &str = ".github/workflows/images.yml";
/// `github.workflow_ref` of the build (`owner/repo/path@ref`).
pub const WORKFLOW_LABEL: &str = "cognia.build.workflow";
/// `github.event_name` of the build.
pub const EVENT_LABEL: &str = "cognia.build.event";
/// `github.sha` of the build.
pub const REVISION_LABEL: &str = "cognia.build.revision";

const PULL_REQUEST_EVENTS: [&str; 2] = ["pull_request", "pull_request_target"];
const SLSA_V02: &str = "https://slsa.dev/provenance/v0.2";
const SLSA_V1: &str = "https://slsa.dev/provenance/v1";
const BUILDKIT_METADATA_V02: &str = "https://mobyproject.org/buildkit@v1#metadata";

/// Who must have built a release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseBuilder {
    /// `owner/repo`.
    pub repository: String,
    /// The workflow file within it.
    pub workflow: String,
}

impl Default for ReleaseBuilder {
    fn default() -> Self {
        Self {
            repository: RELEASE_REPOSITORY.into(),
            workflow: RELEASE_WORKFLOW.into(),
        }
    }
}

impl ReleaseBuilder {
    /// The release workflow of another `owner/repo`, for a release line of
    /// its own. Anything that is not one GitHub owner and one repository is
    /// refused here, so a typo stops the agent instead of refusing every
    /// release it is later asked for.
    pub fn for_repository(repository: &str) -> Result<Self, String> {
        let valid_part = |part: &str| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        };
        match repository.split_once('/') {
            Some((owner, name)) if valid_part(owner) && valid_part(name) => Ok(Self {
                repository: repository.to_string(),
                ..Self::default()
            }),
            _ => Err(format!(
                "release repository {repository:?} is not a GitHub owner/repo"
            )),
        }
    }
}

/// Why an image is not admitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProvenanceRefusal {
    /// No SLSA provenance is attached for the platform (a platform manifest
    /// digest, a registry that flattened the index, a build without it).
    Missing(String),
    /// Provenance is attached but does not say what a release must.
    Mismatch(String),
}

impl ProvenanceRefusal {
    /// `provenance_missing` or `provenance_mismatch`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Missing(_) => "provenance_missing",
            Self::Mismatch(_) => "provenance_mismatch",
        }
    }

    pub fn detail(&self) -> &str {
        match self {
            Self::Missing(detail) | Self::Mismatch(detail) => detail,
        }
    }
}

impl fmt::Display for ProvenanceRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.detail())
    }
}

impl std::error::Error for ProvenanceRefusal {}

fn text(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// `https://github.com/Owner/Repo.git/` → `https://github.com/owner/repo`.
fn normalized_source(source: &str) -> String {
    let lower = source.trim().to_ascii_lowercase();
    let trimmed = lower.trim_end_matches('/');
    trimmed.strip_suffix(".git").unwrap_or(trimmed).to_string()
}

/// `<digits>` or `<digits>/attempts/<digits>` (a re-run).
fn is_run_path(rest: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    match rest.split_once("/attempts/") {
        Some((run, attempt)) => digits(run) && digits(attempt),
        None => digits(rest),
    }
}

/// Everything `statement` fails to say about the build of `manifest_digest`
/// from `source_revision`; empty when it admits the release.
pub fn statement_problems(
    statement: &Value,
    manifest_digest: &str,
    source_revision: &str,
    builder: &ReleaseBuilder,
) -> Vec<String> {
    let mut problems = Vec::new();
    let predicate_type = text(statement.get("predicateType")).unwrap_or_default();
    let v1 = match predicate_type {
        SLSA_V02 => false,
        SLSA_V1 => true,
        other => {
            problems.push(format!(
                "predicate type {other:?} is not SLSA provenance v0.2 or v1"
            ));
            return problems;
        }
    };
    let predicate = statement.get("predicate").unwrap_or(&Value::Null);

    let wanted_hex = manifest_digest
        .strip_prefix("sha256:")
        .unwrap_or(manifest_digest)
        .to_ascii_lowercase();
    let describes_manifest = statement
        .get("subject")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|subject| {
            text(subject.pointer("/digest/sha256"))
                .is_some_and(|hex| hex.eq_ignore_ascii_case(&wanted_hex))
        });
    if !describes_manifest {
        problems.push(format!(
            "it describes another manifest than {manifest_digest}"
        ));
    }

    let repository = builder.repository.to_ascii_lowercase();
    let builder_id = text(if v1 {
        predicate.pointer("/runDetails/builder/id")
    } else {
        predicate.pointer("/builder/id")
    })
    .unwrap_or_default();
    let run_prefix = format!("https://github.com/{repository}/actions/runs/");
    let builder_lower = builder_id.to_ascii_lowercase();
    if !builder_lower
        .strip_prefix(&run_prefix)
        .is_some_and(is_run_path)
    {
        problems.push(format!(
            "builder {builder_id:?} is not a GitHub Actions run of {}",
            builder.repository
        ));
    }

    let args = if v1 {
        predicate.pointer("/buildDefinition/externalParameters/request/args")
    } else {
        predicate.pointer("/invocation/parameters/args")
    }
    .and_then(Value::as_object);
    let label = |name: &str| {
        args.and_then(|args| args.get(&format!("label:{name}")))
            .and_then(Value::as_str)
    };
    let workflow_prefix = format!(
        "{repository}/{}@",
        builder
            .workflow
            .trim_start_matches("./")
            .to_ascii_lowercase()
    );
    match label(WORKFLOW_LABEL) {
        Some(workflow) if workflow.to_ascii_lowercase().starts_with(&workflow_prefix) => {}
        Some(workflow) => problems.push(format!(
            "it was built by workflow {workflow:?}, not {}/{}",
            builder.repository, builder.workflow
        )),
        None => problems.push(format!("the build names no workflow ({WORKFLOW_LABEL})")),
    }
    match label(EVENT_LABEL) {
        Some(event) if PULL_REQUEST_EVENTS.contains(&event) => {
            problems.push(format!("it was built for a {event} event"))
        }
        Some(event) if !event.trim().is_empty() => {}
        _ => problems.push(format!("the build names no event ({EVENT_LABEL})")),
    }
    match label(REVISION_LABEL) {
        Some(revision) if revision.eq_ignore_ascii_case(source_revision) => {}
        Some(revision) => problems.push(format!(
            "it was built from {revision}, not the release's {source_revision}"
        )),
        None => problems.push(format!("the build names no commit ({REVISION_LABEL})")),
    }

    let vcs = if v1 {
        predicate.pointer("/runDetails/metadata/buildkit_metadata/vcs")
    } else {
        predicate
            .get("metadata")
            .and_then(|metadata| metadata.get(BUILDKIT_METADATA_V02))
            .and_then(|metadata| metadata.get("vcs"))
    };
    if let Some(revision) = text(vcs.and_then(|vcs| vcs.get("revision"))) {
        if !revision.eq_ignore_ascii_case(source_revision) {
            problems.push(format!(
                "BuildKit recorded commit {revision}, not the release's {source_revision}"
            ));
        }
    }
    if let Some(source) = text(vcs.and_then(|vcs| vcs.get("source"))) {
        if normalized_source(source) != format!("https://github.com/{repository}") {
            problems.push(format!(
                "BuildKit recorded source {source}, not {}",
                builder.repository
            ));
        }
    }
    problems
}

/// Whether one of `statements` (the SLSA provenance attached for the
/// platform manifest `manifest_digest`) admits a release built from
/// `source_revision`.
pub fn admit_provenance(
    statements: &[Value],
    manifest_digest: &str,
    source_revision: &str,
    builder: &ReleaseBuilder,
) -> Result<(), ProvenanceRefusal> {
    if statements.is_empty() {
        return Err(ProvenanceRefusal::Missing(format!(
            "no SLSA provenance is attached for {manifest_digest}"
        )));
    }
    let mut first = None;
    for statement in statements {
        let problems = statement_problems(statement, manifest_digest, source_revision, builder);
        if problems.is_empty() {
            return Ok(());
        }
        first.get_or_insert(problems);
    }
    Err(ProvenanceRefusal::Mismatch(
        first.unwrap_or_default().join("; "),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const FIXTURE: &str = include_str!("../../../test-fixtures/updates/provenance-statement.json");

    struct Case {
        statements: Vec<(&'static str, Value)>,
        manifest: String,
        revision: String,
        builder: ReleaseBuilder,
    }

    fn case() -> Case {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let expect = &fixture["expect"];
        Case {
            statements: vec![
                ("v0.2", fixture["statements"]["v0.2"].clone()),
                ("v1", fixture["statements"]["v1"].clone()),
            ],
            manifest: expect["manifestDigest"].as_str().unwrap().into(),
            revision: expect["sourceRevision"].as_str().unwrap().into(),
            builder: ReleaseBuilder {
                repository: expect["repository"].as_str().unwrap().into(),
                workflow: expect["workflow"].as_str().unwrap().into(),
            },
        }
    }

    /// The args object of either format.
    fn args(statement: &mut Value) -> &mut Value {
        if statement["predicateType"] == SLSA_V1 {
            &mut statement["predicate"]["buildDefinition"]["externalParameters"]["request"]["args"]
        } else {
            &mut statement["predicate"]["invocation"]["parameters"]["args"]
        }
    }

    fn builder_id(statement: &mut Value) -> &mut Value {
        if statement["predicateType"] == SLSA_V1 {
            &mut statement["predicate"]["runDetails"]["builder"]["id"]
        } else {
            &mut statement["predicate"]["builder"]["id"]
        }
    }

    fn vcs(statement: &mut Value) -> &mut Value {
        if statement["predicateType"] == SLSA_V1 {
            &mut statement["predicate"]["runDetails"]["metadata"]["buildkit_metadata"]["vcs"]
        } else {
            &mut statement["predicate"]["metadata"][BUILDKIT_METADATA_V02]["vcs"]
        }
    }

    #[test]
    fn the_release_workflows_build_is_admitted_in_both_formats() {
        let case = case();
        assert_eq!(RELEASE_REPOSITORY, case.builder.repository);
        assert_eq!(RELEASE_WORKFLOW, case.builder.workflow);
        for (format, statement) in &case.statements {
            assert_eq!(
                statement_problems(statement, &case.manifest, &case.revision, &case.builder),
                Vec::<String>::new(),
                "{format}"
            );
            assert_eq!(
                admit_provenance(
                    std::slice::from_ref(statement),
                    &case.manifest,
                    &case.revision,
                    &ReleaseBuilder::default()
                ),
                Ok(())
            );
        }
        // A re-run attempt of the same run is the same builder.
        let mut rerun = case.statements[0].1.clone();
        *builder_id(&mut rerun) =
            json!("https://github.com/cognia-labs/cognia-next/actions/runs/12345678901/attempts/2");
        assert!(
            statement_problems(&rerun, &case.manifest, &case.revision, &case.builder).is_empty()
        );
    }

    #[test]
    fn nothing_attached_is_missing() {
        let case = case();
        let refusal =
            admit_provenance(&[], &case.manifest, &case.revision, &case.builder).unwrap_err();
        assert_eq!(refusal.code(), "provenance_missing");
        assert!(refusal.to_string().starts_with("provenance_missing: "));
    }

    #[test]
    fn refuses_every_build_that_is_not_the_releases() {
        type Mutation = fn(&mut Value);
        let mutations: [(&str, Mutation); 12] = [
            ("fork", |s| {
                *builder_id(s) = json!("https://github.com/someone/cognia-next/actions/runs/1")
            }),
            ("not actions", |s| {
                *builder_id(s) = json!("https://ci.example/build/1")
            }),
            ("pull request", |s| {
                args(s)["label:cognia.build.event"] = json!("pull_request")
            }),
            ("pr target", |s| {
                args(s)["label:cognia.build.event"] = json!("pull_request_target")
            }),
            ("no event", |s| {
                args(s)
                    .as_object_mut()
                    .unwrap()
                    .remove("label:cognia.build.event");
            }),
            ("other workflow", |s| {
                args(s)["label:cognia.build.workflow"] =
                    json!("cognia-labs/cognia-next/.github/workflows/ci.yml@refs/heads/dev")
            }),
            ("no workflow", |s| {
                args(s)
                    .as_object_mut()
                    .unwrap()
                    .remove("label:cognia.build.workflow");
            }),
            ("other commit", |s| {
                args(s)["label:cognia.build.revision"] = json!("0".repeat(40))
            }),
            ("vcs commit", |s| vcs(s)["revision"] = json!("1".repeat(40))),
            ("vcs source", |s| {
                vcs(s)["source"] = json!("https://github.com/someone/cognia-next.git")
            }),
            ("other manifest", |s| {
                s["subject"][0]["digest"]["sha256"] = json!("f".repeat(64))
            }),
            ("not slsa", |s| {
                s["predicateType"] = json!("https://spdx.dev/Document")
            }),
        ];
        let case = case();
        for (format, statement) in &case.statements {
            for (name, mutate) in mutations {
                let mut changed = statement.clone();
                mutate(&mut changed);
                let refusal =
                    admit_provenance(&[changed], &case.manifest, &case.revision, &case.builder)
                        .unwrap_err();
                assert_eq!(refusal.code(), "provenance_mismatch", "{format} {name}");
            }
        }
    }

    #[test]
    fn one_admitting_statement_is_enough_and_vcs_is_optional() {
        let case = case();
        let mut fork = case.statements[0].1.clone();
        *builder_id(&mut fork) = json!("https://github.com/someone/x/actions/runs/1");
        assert_eq!(
            admit_provenance(
                &[fork, case.statements[1].1.clone()],
                &case.manifest,
                &case.revision,
                &case.builder
            ),
            Ok(())
        );
        // BuildKit records VCS only for a git context; its absence is fine,
        // the workflow's own labels are what must agree.
        let mut bare = case.statements[0].1.clone();
        bare["predicate"]["metadata"]
            .as_object_mut()
            .unwrap()
            .remove(BUILDKIT_METADATA_V02);
        assert!(
            statement_problems(&bare, &case.manifest, &case.revision, &case.builder).is_empty()
        );
        // A source URL spelled with `.git` and a trailing slash is the same repository.
        let mut spelled = case.statements[0].1.clone();
        vcs(&mut spelled)["source"] = json!("https://github.com/Cognia-Labs/cognia-next.git/");
        assert!(
            statement_problems(&spelled, &case.manifest, &case.revision, &case.builder).is_empty()
        );
    }

    #[test]
    fn a_release_line_names_one_github_repository() {
        let fork = ReleaseBuilder::for_repository("example-org/cognia.fork").unwrap();
        assert_eq!(fork.repository, "example-org/cognia.fork");
        assert_eq!(fork.workflow, RELEASE_WORKFLOW);
        for bad in [
            "",
            "cognia-labs",
            "/cognia-next",
            "cognia-labs/",
            "cognia-labs/cognia-next/extra",
            "../cognia-next",
            "cognia labs/cognia-next",
            "cognia-labs/cognia-next@main",
        ] {
            let error = ReleaseBuilder::for_repository(bad).unwrap_err();
            assert!(error.contains("owner/repo"), "{bad:?}: {error}");
        }
    }
}
