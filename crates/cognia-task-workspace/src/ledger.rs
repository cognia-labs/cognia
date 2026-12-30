//! Patch ledger for task workspaces: builds unified-diff patch sets from
//! captured resource changes, validates preflight state, and applies or
//! reverts selected files and hunks with conflict reporting.

use crate::{
    snapshot::detect_binary, store::WorkspaceStore, AppliedFile, ApplyOutcome, ChangeKind,
    ConflictOperation, ContributionOrigin, PatchConflict, PatchFile, PatchHunk, PatchSelection,
    PatchSet, PatchState, ResourceChange, ResourceKind, SessionNetFileKind,
};
use cognia_core::process_probe::background_command;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct EntryPayload {
    pub(crate) bytes: Vec<u8>,
    pub(crate) kind: ResourceKind,
    pub(crate) mode: Option<u32>,
}

#[derive(Clone)]
struct PlannedWrite {
    path: String,
    before: Option<EntryPayload>,
    after: Option<EntryPayload>,
}

struct PreflightContext<'a> {
    workspace_root: &'a Path,
    scratch_root: &'a Path,
    store: &'a mut WorkspaceStore,
    now: i64,
}

/// Parameters controlling a patch-apply operation.
pub struct ApplyOptions {
    pub revision: u64,
    pub now: i64,
    pub allow_irreversible: bool,
}

/// Parameters controlling a patch-undo operation.
pub struct UndoOptions {
    pub revision: u64,
    pub now: i64,
    /// When true, any conflict aborts the entire undo without writing clean
    /// files (used by multi-root bundle compensation). Interactive undo leaves
    /// conflicts reported per file (ADR-0267).
    pub atomic_preflight: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum AppliedFileCoverage {
    None,
    Partial(Vec<String>),
    Full,
}

struct UndoUnit {
    selection: PatchSelection,
    plans: Vec<PlannedWrite>,
    full_file_revert: bool,
    remaining_hunks: Vec<String>,
}

/// Builds a [`PatchSet`] with line-level hunks for text files from a run's
/// captured [`ResourceChange`] list.
pub fn build_patch_set(
    task_id: &str,
    run_id: &str,
    base_revision: u64,
    changes: &[ResourceChange],
    store: &mut WorkspaceStore,
    scratch_root: &Path,
    now: i64,
) -> Result<PatchSet, String> {
    let mut files = Vec::with_capacity(changes.len());
    for change in changes {
        let (hunks, binary) = if !change.binary && change.resource_kind == ResourceKind::File {
            build_hunks(change, store, scratch_root, now)?
        } else {
            (Vec::new(), change.binary)
        };
        files.push(PatchFile {
            path: change.path.clone(),
            old_path: change.old_path.clone(),
            kind: change.kind,
            origin: change.origin,
            resource_kind: change.resource_kind,
            before_hash: change.before_hash.clone(),
            after_hash: change.hash.clone(),
            before_mode: change.before_mode,
            after_mode: change.after_mode,
            binary,
            hunks,
        });
    }
    Ok(PatchSet {
        patch_id: format!("patch:{run_id}"),
        task_id: task_id.to_string(),
        run_id: run_id.to_string(),
        state: PatchState::Ready,
        base_revision,
        applied_revision: None,
        files,
        applied_files: Vec::new(),
        applied_selection: Vec::new(),
        applied_selection_known: false,
        conflict_operation: None,
        conflict_selection: Vec::new(),
        reversible: true,
        irreversible_reason: None,
        created_at: now,
    })
}

pub fn apply(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    selection: &[PatchSelection],
    options: ApplyOptions,
) -> Result<ApplyOutcome, String> {
    if patch.state == PatchState::Conflict
        && patch.conflict_operation == Some(ConflictOperation::Undo)
    {
        return Err(
            "patch set has an unresolved undo conflict; resolve the conflict before applying"
                .into(),
        );
    }
    if !matches!(
        patch.state,
        PatchState::Ready | PatchState::Applied | PatchState::Reverted | PatchState::Conflict
    ) {
        return Err(format!("patch set is not ready: {:?}", patch.state));
    }
    let effective_selection = effective_apply_selection(patch, selection)?;
    let (plans, conflicts) = plan_apply(
        workspace_root,
        scratch_root,
        store,
        patch,
        &effective_selection,
        options.now,
    )?;
    if !conflicts.is_empty() {
        patch.state = PatchState::Conflict;
        patch.conflict_operation = Some(ConflictOperation::Apply);
        patch.conflict_selection = effective_selection;
        return Ok(ApplyOutcome {
            state: PatchState::Conflict,
            revision: options.revision,
            conflicts,
        });
    }

    let retained = persist_plan_blobs(store, &plans, options.now, options.allow_irreversible)?;
    patch.record_inverse_retention(retained);
    let mut captured_patch = patch.clone();
    fill_applied_patch(
        scratch_root,
        store,
        &mut captured_patch,
        &plans,
        &effective_selection,
        options.revision,
        options.now,
    )?;
    let capture = prepare_capture(
        PreflightContext {
            workspace_root,
            scratch_root,
            store,
            now: options.now,
        },
        &captured_patch,
        &plans,
        &effective_selection,
        options.revision,
        "apply",
    );
    if let Err(failure) = commit_plans(workspace_root, &plans) {
        finish_failed_capture(store, capture.as_deref(), &failure);
        return Err(failure.to_string());
    }
    *patch = captured_patch;
    finish_capture(store, capture.as_deref());
    Ok(ApplyOutcome {
        state: PatchState::Applied,
        revision: options.revision,
        conflicts: Vec::new(),
    })
}

/// Run the exact apply preflight without mutating either the patch or the
/// target directory. Bundle orchestration uses this to precheck every root
/// before the first write.
pub(crate) fn precheck(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &PatchSet,
    selection: &[PatchSelection],
    now: i64,
) -> Result<Vec<PatchConflict>, String> {
    if patch.state == PatchState::Conflict
        && patch.conflict_operation == Some(ConflictOperation::Undo)
    {
        return Err(
            "patch set has an unresolved undo conflict; resolve the conflict before applying"
                .into(),
        );
    }
    if !matches!(
        patch.state,
        PatchState::Ready | PatchState::Applied | PatchState::Reverted | PatchState::Conflict
    ) {
        return Err(format!("patch set is not ready: {:?}", patch.state));
    }
    let effective_selection = effective_apply_selection(patch, selection)?;
    plan_apply(
        workspace_root,
        scratch_root,
        store,
        patch,
        &effective_selection,
        now,
    )
    .map(|(_, conflicts)| conflicts)
}

fn patch_file_is_in_applied(patch: &PatchSet, file: &PatchFile) -> bool {
    patch.applied_files.iter().any(|applied| {
        applied.path == file.path
            || (file.kind == ChangeKind::Renamed
                && file.old_path.as_deref() == Some(applied.path.as_str()))
    })
}

fn applied_hunks_for_file(patch: &PatchSet, file: &PatchFile) -> AppliedFileCoverage {
    if !patch_file_is_in_applied(patch, file) {
        return AppliedFileCoverage::None;
    }
    if patch.applied_selection.is_empty() {
        return AppliedFileCoverage::Full;
    }
    let Some(selected) = patch
        .applied_selection
        .iter()
        .find(|item| item.path == file.path)
    else {
        return AppliedFileCoverage::Full;
    };
    if selected.hunk_ids.is_empty() || file.hunks.is_empty() {
        return AppliedFileCoverage::Full;
    }
    let applied_set: HashSet<&str> = selected.hunk_ids.iter().map(String::as_str).collect();
    let ordered: Vec<String> = file
        .hunks
        .iter()
        .filter(|hunk| applied_set.contains(hunk.id.as_str()))
        .map(|hunk| hunk.id.clone())
        .collect();
    if ordered.is_empty() {
        AppliedFileCoverage::None
    } else if ordered.len() == file.hunks.len() {
        AppliedFileCoverage::Full
    } else {
        AppliedFileCoverage::Partial(ordered)
    }
}

fn effective_apply_selection(
    patch: &PatchSet,
    selection: &[PatchSelection],
) -> Result<Vec<PatchSelection>, String> {
    let raw_selection: &[PatchSelection] = if selection.is_empty()
        && patch.state == PatchState::Conflict
        && patch.conflict_operation != Some(ConflictOperation::Undo)
        && !patch.conflict_selection.is_empty()
    {
        &patch.conflict_selection
    } else {
        selection
    };

    if raw_selection.is_empty() {
        if patch.files.is_empty() {
            return Ok(Vec::new());
        }
        let mut remaining = Vec::new();
        for file in &patch.files {
            match applied_hunks_for_file(patch, file) {
                AppliedFileCoverage::None => remaining.push(PatchSelection {
                    path: file.path.clone(),
                    hunk_ids: Vec::new(),
                }),
                AppliedFileCoverage::Partial(applied_ids) => {
                    let applied_set: HashSet<&str> =
                        applied_ids.iter().map(String::as_str).collect();
                    let missing: Vec<String> = file
                        .hunks
                        .iter()
                        .filter(|hunk| !applied_set.contains(hunk.id.as_str()))
                        .map(|hunk| hunk.id.clone())
                        .collect();
                    if !missing.is_empty() {
                        remaining.push(PatchSelection {
                            path: file.path.clone(),
                            hunk_ids: missing,
                        });
                    }
                }
                AppliedFileCoverage::Full => {}
            }
        }
        if remaining.is_empty() {
            return Err("patch set is already fully applied".into());
        }
        return Ok(remaining);
    }

    let _ = selected_paths(raw_selection)?;
    let mut effective = Vec::new();
    let mut matched_any = false;
    for item in raw_selection {
        let Some(file) = patch.files.iter().find(|candidate| candidate.path == item.path) else {
            continue;
        };
        matched_any = true;
        match applied_hunks_for_file(patch, file) {
            AppliedFileCoverage::None => effective.push(item.clone()),
            AppliedFileCoverage::Full => {
                return Err(format!("resource is already applied: {}", file.path));
            }
            AppliedFileCoverage::Partial(applied_ids) => {
                let applied_set: HashSet<&str> = applied_ids.iter().map(String::as_str).collect();
                let requested: Vec<String> = if item.hunk_ids.is_empty() {
                    file.hunks
                        .iter()
                        .filter(|hunk| !applied_set.contains(hunk.id.as_str()))
                        .map(|hunk| hunk.id.clone())
                        .collect()
                } else {
                    item.hunk_ids
                        .iter()
                        .filter(|id| !applied_set.contains(id.as_str()))
                        .cloned()
                        .collect()
                };
                if requested.is_empty() {
                    return Err(format!("selected change is already applied: {}", file.path));
                }
                effective.push(PatchSelection {
                    path: file.path.clone(),
                    hunk_ids: requested,
                });
            }
        }
    }
    if !matched_any && !patch.files.is_empty() {
        return Err("patch selection did not match any resource".into());
    }
    Ok(effective)
}

fn plan_apply(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &PatchSet,
    selection: &[PatchSelection],
    now: i64,
) -> Result<(Vec<PlannedWrite>, Vec<PatchConflict>), String> {
    let selected_paths = selected_paths(selection)?;
    let files = patch
        .files
        .iter()
        .filter(|file| {
            selected_paths
                .as_ref()
                .is_none_or(|paths| paths.contains(&file.path))
        })
        .collect::<Vec<_>>();
    if files.is_empty() && !patch.files.is_empty() {
        return Err("patch selection did not match any resource".into());
    }

    let mut plans = Vec::new();
    let mut conflicts = Vec::new();
    let mut context = PreflightContext {
        workspace_root,
        scratch_root,
        store,
        now,
    };
    for file in files {
        let hunk_ids = selection
            .iter()
            .find(|item| item.path == file.path)
            .map(|item| item.hunk_ids.as_slice())
            .unwrap_or_default();
        preflight_patch_file(&mut context, file, hunk_ids, &mut plans, &mut conflicts)?;
    }
    Ok((plans, conflicts))
}

pub fn undo_with_options(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    selection: &[PatchSelection],
    options: UndoOptions,
) -> Result<ApplyOutcome, String> {
    if patch.state == PatchState::Conflict
        && patch.conflict_operation == Some(ConflictOperation::Apply)
    {
        return Err(
            "patch set has an unresolved apply conflict; resolve the conflict before undoing"
                .into(),
        );
    }
    if patch.state != PatchState::Applied && patch.state != PatchState::Conflict {
        return Err(format!("patch set is not applied: {:?}", patch.state));
    }
    if !patch.reversible {
        return Err(crate::IrreversibleReason::undo_refusal(patch.irreversible_reason).into());
    }

    let targets = effective_undo_selection(patch, selection)?;
    let mut ready_units = Vec::new();
    let mut conflicts = Vec::new();
    let mut conflicted_selections = Vec::new();

    for target in &targets {
        match plan_undo_unit(workspace_root, scratch_root, store, patch, target, options.now)? {
            UndoUnitPlan::Ready(unit) => ready_units.push(unit),
            UndoUnitPlan::Conflict(unit_conflicts) => {
                conflicts.extend(unit_conflicts);
                conflicted_selections.push(target.clone());
            }
        }
    }

    if !conflicts.is_empty() && options.atomic_preflight {
        patch.state = PatchState::Conflict;
        patch.conflict_operation = Some(ConflictOperation::Undo);
        patch.conflict_selection = targets;
        return Ok(ApplyOutcome {
            state: PatchState::Conflict,
            revision: options.revision,
            conflicts,
        });
    }

    let ready_plans: Vec<PlannedWrite> = ready_units
        .iter()
        .flat_map(|unit| unit.plans.iter().cloned())
        .collect();
    if !ready_plans.is_empty() {
        // Partial hunk reverts leave remaining applied hunks on disk; retain the
        // intermediate post-undo blob so a subsequent whole-file undo merges cleanly.
        let partial_plans: Vec<PlannedWrite> = ready_units
            .iter()
            .filter(|unit| !unit.full_file_revert)
            .flat_map(|unit| unit.plans.iter().cloned())
            .collect();
        if !partial_plans.is_empty() {
            let retained = persist_plan_blobs(store, &partial_plans, options.now, true)?;
            patch.record_inverse_retention(retained);
        }
    }

    let mut captured_patch = patch.clone();
    apply_reverted_units(
        scratch_root,
        store,
        &mut captured_patch,
        &ready_units,
        options.now,
    )?;
    if !conflicts.is_empty() {
        captured_patch.state = PatchState::Conflict;
        captured_patch.conflict_operation = Some(ConflictOperation::Undo);
        captured_patch.conflict_selection = conflicted_selections;
    } else if captured_patch.applied_files.is_empty() {
        captured_patch.state = PatchState::Reverted;
        captured_patch.conflict_operation = None;
        captured_patch.conflict_selection.clear();
    } else {
        captured_patch.state = PatchState::Applied;
        captured_patch.conflict_operation = None;
        captured_patch.conflict_selection.clear();
    }

    if !ready_plans.is_empty() {
        let reverted_selection: Vec<PatchSelection> = ready_units
            .iter()
            .map(|unit| unit.selection.clone())
            .collect();
        let capture = prepare_capture(
            PreflightContext {
                workspace_root,
                scratch_root,
                store,
                now: options.now,
            },
            &captured_patch,
            &ready_plans,
            &reverted_selection,
            options.revision,
            "undo",
        );
        if let Err(failure) = commit_plans(workspace_root, &ready_plans) {
            finish_failed_capture(store, capture.as_deref(), &failure);
            return Err(failure.to_string());
        }
        finish_capture(store, capture.as_deref());
    }

    *patch = captured_patch;
    Ok(ApplyOutcome {
        state: patch.state,
        revision: options.revision,
        conflicts,
    })
}

pub fn force_undo(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    selection: &[PatchSelection],
    revision: u64,
    now: i64,
) -> Result<ApplyOutcome, String> {
    if patch.state != PatchState::Conflict
        || patch.conflict_operation != Some(ConflictOperation::Undo)
    {
        return Err(format!("patch set is not in undo conflict: {:?}", patch.state));
    }
    if !patch.reversible {
        return Err(crate::IrreversibleReason::undo_refusal(patch.irreversible_reason).into());
    }

    let targets = effective_undo_selection(patch, selection)?;
    let mut ready_units = Vec::new();
    for target in &targets {
        ready_units.push(plan_force_undo_unit(
            workspace_root,
            scratch_root,
            store,
            patch,
            target,
            now,
        )?);
    }

    let ready_plans: Vec<PlannedWrite> = ready_units
        .iter()
        .flat_map(|unit| unit.plans.iter().cloned())
        .collect();
    let partial_plans: Vec<PlannedWrite> = ready_units
        .iter()
        .filter(|unit| !unit.full_file_revert)
        .flat_map(|unit| unit.plans.iter().cloned())
        .collect();
    if !partial_plans.is_empty() {
        let retained = persist_plan_blobs(store, &partial_plans, now, true)?;
        patch.record_inverse_retention(retained);
    }

    let mut captured_patch = patch.clone();
    apply_reverted_units(scratch_root, store, &mut captured_patch, &ready_units, now)?;
    captured_patch.conflict_operation = None;
    captured_patch.conflict_selection.clear();
    captured_patch.state = if captured_patch.applied_files.is_empty() {
        PatchState::Reverted
    } else {
        PatchState::Applied
    };

    if !ready_plans.is_empty() {
        let reverted_selection: Vec<PatchSelection> = ready_units
            .iter()
            .map(|unit| unit.selection.clone())
            .collect();
        let capture = prepare_capture(
            PreflightContext {
                workspace_root,
                scratch_root,
                store,
                now,
            },
            &captured_patch,
            &ready_plans,
            &reverted_selection,
            revision,
            "undo",
        );
        if let Err(failure) = commit_plans(workspace_root, &ready_plans) {
            finish_failed_capture(store, capture.as_deref(), &failure);
            return Err(failure.to_string());
        }
        finish_capture(store, capture.as_deref());
    }

    *patch = captured_patch;
    Ok(ApplyOutcome {
        state: patch.state,
        revision,
        conflicts: Vec::new(),
    })
}

enum UndoUnitPlan {
    Ready(UndoUnit),
    Conflict(Vec<PatchConflict>),
}

fn effective_undo_selection(
    patch: &PatchSet,
    selection: &[PatchSelection],
) -> Result<Vec<PatchSelection>, String> {
    let raw_selection: &[PatchSelection] = if selection.is_empty()
        && patch.state == PatchState::Conflict
        && patch.conflict_operation == Some(ConflictOperation::Undo)
        && !patch.conflict_selection.is_empty()
    {
        &patch.conflict_selection
    } else {
        selection
    };

    if !raw_selection.is_empty() {
        let _ = selected_paths(raw_selection)?;
        let mut matched = Vec::new();
        for item in raw_selection {
            if let Some(file) = patch.files.iter().find(|candidate| candidate.path == item.path) {
                if !patch_file_is_in_applied(patch, file) {
                    continue;
                }
                matched.push(item.clone());
            } else if patch.applied_files.iter().any(|af| af.path == item.path) {
                matched.push(item.clone());
            }
        }
        if matched.is_empty() && !patch.applied_files.is_empty() {
            return Err("patch selection did not match any applied resource".into());
        }
        return Ok(matched);
    }

    // Empty selection (whole-run undo).
    if patch.files.is_empty() {
        return Ok(patch
            .applied_files
            .iter()
            .map(|file| PatchSelection {
                path: file.path.clone(),
                hunk_ids: Vec::new(),
            })
            .collect());
    }

    let applied_patch_files: Vec<&PatchFile> = patch
        .files
        .iter()
        .filter(|file| patch_file_is_in_applied(patch, file))
        .collect();
    if applied_patch_files.is_empty() {
        return Ok(Vec::new());
    }

    // A03 safety guard: never implicitly undo explicit User uploads, and when
    // a run has mixed attribution (both Agent and Unknown/User files), default
    // empty-selection undo to attributed Agent files only.
    let has_agent = applied_patch_files
        .iter()
        .any(|file| file.origin == ContributionOrigin::Agent);
    let non_user: Vec<&PatchFile> = applied_patch_files
        .iter()
        .copied()
        .filter(|file| file.origin != ContributionOrigin::User)
        .collect();
    if non_user.is_empty() {
        return Err("explicit file selection required to undo user-origin files".into());
    }
    let chosen: Vec<&PatchFile> = if has_agent {
        applied_patch_files
            .into_iter()
            .filter(|file| file.origin == ContributionOrigin::Agent)
            .collect()
    } else {
        non_user
    };
    Ok(chosen
        .into_iter()
        .map(|file| PatchSelection {
            path: file.path.clone(),
            hunk_ids: Vec::new(),
        })
        .collect())
}

fn applied_entries_for_target<'a>(patch: &'a PatchSet, path: &str) -> Vec<&'a AppliedFile> {
    if let Some(file) = patch.files.iter().find(|candidate| candidate.path == path) {
        if file.kind == ChangeKind::Renamed {
            let old_path = file.old_path.as_deref();
            return patch
                .applied_files
                .iter()
                .filter(|af| af.path == file.path || old_path == Some(af.path.as_str()))
                .collect();
        }
    }
    patch
        .applied_files
        .iter()
        .filter(|af| af.path == path)
        .collect()
}

fn plan_undo_unit(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &PatchSet,
    target: &PatchSelection,
    now: i64,
) -> Result<UndoUnitPlan, String> {
    let patch_file = patch.files.iter().find(|file| file.path == target.path);
    if !target.hunk_ids.is_empty() {
        let file = patch_file.ok_or_else(|| {
            format!("resource does not support hunk selection: {}", target.path)
        })?;
        if file.kind != ChangeKind::Modified
            || file.binary
            || file.resource_kind != ResourceKind::File
        {
            return Err(format!(
                "resource does not support hunk selection: {}",
                file.path
            ));
        }
        let applied_hunks: Vec<String> = match applied_hunks_for_file(patch, file) {
            AppliedFileCoverage::None => {
                return Err(format!("resource is not applied: {}", file.path));
            }
            AppliedFileCoverage::Full => file.hunks.iter().map(|h| h.id.clone()).collect(),
            AppliedFileCoverage::Partial(ids) => ids,
        };
        let applied_set: HashSet<&str> = applied_hunks.iter().map(String::as_str).collect();
        let requested: Vec<String> = target
            .hunk_ids
            .iter()
            .filter(|id| applied_set.contains(id.as_str()))
            .cloned()
            .collect();
        if requested.is_empty() {
            return Err(format!("selected hunks are not applied: {}", file.path));
        }
        let requested_set: HashSet<&str> = requested.iter().map(String::as_str).collect();
        let remaining_hunks: Vec<String> = applied_hunks
            .iter()
            .filter(|id| !requested_set.contains(id.as_str()))
            .cloned()
            .collect();
        if !remaining_hunks.is_empty() {
            let before_payload = payload_from_store(
                store,
                file.before_hash.as_deref(),
                Some(ResourceKind::File),
                file.before_mode,
                now,
            )?
            .ok_or_else(|| format!("hunk selection missing baseline: {}", file.path))?;
            verify_stored_hunks_integrity(scratch_root, file, &before_payload.bytes, store, now)?;
            let hunk_bytes = apply_selected_hunks(
                scratch_root,
                file,
                &requested,
                &before_payload.bytes,
                store,
                now,
            )?;
            let current = read_entry(workspace_root, &file.path)?;
            let base = Some(EntryPayload {
                bytes: hunk_bytes,
                kind: ResourceKind::File,
                mode: before_payload.mode,
            });
            let desired = Some(before_payload);
            return match merge_entry(scratch_root, &file.path, current.clone(), base, desired, false)?
            {
                MergeResult::Ready(after) => Ok(UndoUnitPlan::Ready(UndoUnit {
                    selection: PatchSelection {
                        path: file.path.clone(),
                        hunk_ids: requested,
                    },
                    plans: vec![PlannedWrite {
                        path: file.path.clone(),
                        before: current,
                        after,
                    }],
                    full_file_revert: false,
                    remaining_hunks,
                })),
                MergeResult::Conflict(reason) => Ok(UndoUnitPlan::Conflict(vec![PatchConflict {
                    path: file.path.clone(),
                    reason,
                }])),
            };
        }
        // All currently applied hunks were selected: fall through to whole-file revert.
    }

    let entries = applied_entries_for_target(patch, &target.path);
    let mut plans = Vec::with_capacity(entries.len());
    let mut unit_conflicts = Vec::new();
    for file in entries {
        let current = read_entry(workspace_root, &file.path)?;
        let base = payload_from_store(
            store,
            file.after_apply_hash.as_deref(),
            file.after_kind,
            file.after_mode,
            now,
        )?;
        let desired = payload_from_store(
            store,
            file.before_apply_hash.as_deref(),
            file.before_kind,
            file.before_mode,
            now,
        )?;
        match merge_entry(
            scratch_root,
            &file.path,
            current.clone(),
            base,
            desired,
            file.binary,
        )? {
            MergeResult::Ready(after) => plans.push(PlannedWrite {
                path: file.path.clone(),
                before: current,
                after,
            }),
            MergeResult::Conflict(reason) => unit_conflicts.push(PatchConflict {
                path: file.path.clone(),
                reason,
            }),
        }
    }
    if !unit_conflicts.is_empty() {
        return Ok(UndoUnitPlan::Conflict(unit_conflicts));
    }
    Ok(UndoUnitPlan::Ready(UndoUnit {
        selection: PatchSelection {
            path: target.path.clone(),
            hunk_ids: Vec::new(),
        },
        plans,
        full_file_revert: true,
        remaining_hunks: Vec::new(),
    }))
}

fn plan_force_undo_unit(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &PatchSet,
    target: &PatchSelection,
    now: i64,
) -> Result<UndoUnit, String> {
    let patch_file = patch.files.iter().find(|file| file.path == target.path);
    if !target.hunk_ids.is_empty() {
        let file = patch_file.ok_or_else(|| {
            format!("resource does not support hunk selection: {}", target.path)
        })?;
        let applied_hunks: Vec<String> = match applied_hunks_for_file(patch, file) {
            AppliedFileCoverage::None => {
                return Err(format!("resource is not applied: {}", file.path));
            }
            AppliedFileCoverage::Full => file.hunks.iter().map(|h| h.id.clone()).collect(),
            AppliedFileCoverage::Partial(ids) => ids,
        };
        let requested_set: HashSet<&str> = target.hunk_ids.iter().map(String::as_str).collect();
        let remaining_hunks: Vec<String> = applied_hunks
            .iter()
            .filter(|id| !requested_set.contains(id.as_str()))
            .cloned()
            .collect();
        if !remaining_hunks.is_empty() {
            let af = patch
                .applied_files
                .iter()
                .find(|candidate| candidate.path == file.path);
            let remaining_bytes = pure_applied_bytes_for_hunks(
                scratch_root,
                store,
                file,
                af.and_then(|entry| entry.before_apply_hash.as_deref()),
                &remaining_hunks,
                now,
            )?
            .ok_or_else(|| format!("hunk selection missing baseline: {}", file.path))?;
            let current = read_entry(workspace_root, &file.path)?;
            let mode = current
                .as_ref()
                .and_then(|e| e.mode)
                .or(af.and_then(|entry| entry.before_mode))
                .or(file.before_mode);
            return Ok(UndoUnit {
                selection: target.clone(),
                plans: vec![PlannedWrite {
                    path: file.path.clone(),
                    before: current,
                    after: Some(EntryPayload {
                        bytes: remaining_bytes,
                        kind: ResourceKind::File,
                        mode,
                    }),
                }],
                full_file_revert: false,
                remaining_hunks,
            });
        }
    }

    let entries = applied_entries_for_target(patch, &target.path);
    let mut plans = Vec::with_capacity(entries.len());
    for file in entries {
        let current = read_entry(workspace_root, &file.path)?;
        let desired = payload_from_store(
            store,
            file.before_apply_hash.as_deref(),
            file.before_kind,
            file.before_mode,
            now,
        )?;
        plans.push(PlannedWrite {
            path: file.path.clone(),
            before: current,
            after: desired,
        });
    }
    Ok(UndoUnit {
        selection: PatchSelection {
            path: target.path.clone(),
            hunk_ids: Vec::new(),
        },
        plans,
        full_file_revert: true,
        remaining_hunks: Vec::new(),
    })
}

/// Reconstruct `before_apply + applied_hunks` cleanly without absorbing any
/// interleaved post-apply user edits `U` (R1-P1 #1, R1-P2 #6).
fn pure_applied_bytes_for_hunks(
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    file: &PatchFile,
    before_apply_hash: Option<&str>,
    applied_hunks: &[String],
    now: i64,
) -> Result<Option<Vec<u8>>, String> {
    let Some(base_hash) = file.before_hash.as_deref() else {
        return Ok(None);
    };
    let base_bytes = store.get_blob(base_hash, now)?;
    let target_on_base = if applied_hunks.is_empty() {
        base_bytes.clone()
    } else {
        apply_selected_hunks(scratch_root, file, applied_hunks, &base_bytes, store, now)?
    };
    let Some(before_apply_hash) = before_apply_hash else {
        return Ok(Some(target_on_base));
    };
    if before_apply_hash == base_hash {
        return Ok(Some(target_on_base));
    }
    let before_apply_bytes = store.get_blob(before_apply_hash, now)?;
    match merge_text(
        scratch_root,
        &file.path,
        &before_apply_bytes,
        &base_bytes,
        &target_on_base,
    )? {
        Some(merged) => Ok(Some(merged)),
        None => Ok(Some(target_on_base)),
    }
}

fn apply_reverted_units(
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    units: &[UndoUnit],
    now: i64,
) -> Result<(), String> {
    let mut coverage_by_path: HashMap<String, AppliedFileCoverage> = patch
        .files
        .iter()
        .map(|file| (file.path.clone(), applied_hunks_for_file(patch, file)))
        .collect();

    for unit in units {
        if unit.full_file_revert {
            let reverted_paths: HashSet<&str> =
                unit.plans.iter().map(|plan| plan.path.as_str()).collect();
            patch
                .applied_files
                .retain(|af| !reverted_paths.contains(af.path.as_str()));
            coverage_by_path.insert(unit.selection.path.clone(), AppliedFileCoverage::None);
        } else {
            let patch_file = patch.files.iter().find(|f| f.path == unit.selection.path);
            for plan in &unit.plans {
                if let Some(af) = patch
                    .applied_files
                    .iter_mut()
                    .find(|candidate| candidate.path == plan.path)
                {
                    let pure_after = if let Some(file) = patch_file {
                        pure_applied_bytes_for_hunks(
                            scratch_root,
                            store,
                            file,
                            af.before_apply_hash.as_deref(),
                            &unit.remaining_hunks,
                            now,
                        )?
                    } else {
                        None
                    };
                    if let Some(bytes) = pure_after {
                        let pure_hash = hash(&bytes);
                        if store.put_blob(&pure_hash, &bytes, now).is_ok() {
                            af.after_apply_hash = Some(pure_hash);
                        } else {
                            af.after_apply_hash = plan.after.as_ref().map(|v| hash(&v.bytes));
                        }
                        af.binary = detect_binary(&bytes);
                    } else {
                        af.after_apply_hash = plan.after.as_ref().map(|v| hash(&v.bytes));
                        af.binary = plan
                            .after
                            .as_ref()
                            .or(plan.before.as_ref())
                            .is_some_and(|v| detect_binary(&v.bytes));
                    }
                    af.after_kind = plan.after.as_ref().map(|v| v.kind);
                    // R2A-2: keep `after_mode` pure (never absorb an interleaved user `chmod`).
                    af.after_mode = if let Some(file) = patch_file {
                        merge_mode(af.before_mode, file.before_mode, file.after_mode)
                            .ok()
                            .flatten()
                            .or(file.after_mode)
                    } else {
                        af.after_mode
                    };
                }
            }
            coverage_by_path.insert(
                unit.selection.path.clone(),
                AppliedFileCoverage::Partial(unit.remaining_hunks.clone()),
            );
        }
    }

    normalize_applied_selection(patch, &coverage_by_path);
    Ok(())
}

fn normalize_applied_selection(
    patch: &mut PatchSet,
    coverage_by_path: &HashMap<String, AppliedFileCoverage>,
) {
    if patch.files.is_empty() {
        patch.applied_selection.clear();
        patch.applied_selection_known = true;
        return;
    }
    let all_full = patch.files.iter().all(|file| {
        matches!(
            coverage_by_path.get(&file.path),
            Some(AppliedFileCoverage::Full)
        )
    });
    if all_full || patch.applied_files.is_empty() {
        patch.applied_selection.clear();
    } else {
        patch.applied_selection = patch
            .files
            .iter()
            .filter_map(|file| match coverage_by_path.get(&file.path) {
                Some(AppliedFileCoverage::Full) => Some(PatchSelection {
                    path: file.path.clone(),
                    hunk_ids: Vec::new(),
                }),
                Some(AppliedFileCoverage::Partial(ids)) if !ids.is_empty() => {
                    Some(PatchSelection {
                        path: file.path.clone(),
                        hunk_ids: ids.clone(),
                    })
                }
                _ => None,
            })
            .collect();
    }
    patch.applied_selection_known = true;
}

pub fn force_apply(
    workspace_root: &Path,
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    selection: &[PatchSelection],
    options: ApplyOptions,
) -> Result<ApplyOutcome, String> {
    if patch.state != PatchState::Conflict {
        return Err(format!("patch set is not conflicted: {:?}", patch.state));
    }
    if patch.conflict_operation == Some(ConflictOperation::Undo) {
        return Err("cannot force-apply a patch set in undo conflict".into());
    }
    let effective_selection = effective_apply_selection(patch, selection)?;
    let selected_paths = selected_paths(&effective_selection)?;
    let files = patch
        .files
        .iter()
        .filter(|file| {
            selected_paths
                .as_ref()
                .is_none_or(|paths| paths.contains(&file.path))
        })
        .collect::<Vec<_>>();
    if files.is_empty() && !patch.files.is_empty() {
        return Err("patch selection did not match any resource".into());
    }
    let mut plans = Vec::new();
    for file in files {
        let hunk_ids = effective_selection
            .iter()
            .find(|item| item.path == file.path)
            .map(|item| item.hunk_ids.as_slice())
            .unwrap_or_default();
        let mut desired = payload_from_store(
            store,
            file.after_hash.as_deref(),
            Some(file.resource_kind),
            file.after_mode,
            options.now,
        )?;
        if !hunk_ids.is_empty() {
            let base = payload_from_store(
                store,
                file.before_hash.as_deref(),
                Some(file.resource_kind),
                file.before_mode,
                options.now,
            )?
            .ok_or_else(|| format!("hunk selection missing baseline: {}", file.path))?;
            let existing_hunks: Vec<String> = match applied_hunks_for_file(patch, file) {
                AppliedFileCoverage::Partial(ids) => ids,
                _ => Vec::new(),
            };
            let mut combined_set: HashSet<&str> =
                existing_hunks.iter().map(String::as_str).collect();
            combined_set.extend(hunk_ids.iter().map(String::as_str));
            let combined: Vec<String> = file
                .hunks
                .iter()
                .filter(|h| combined_set.contains(h.id.as_str()))
                .map(|h| h.id.clone())
                .collect();
            desired = Some(EntryPayload {
                bytes: apply_selected_hunks(
                    scratch_root,
                    file,
                    &combined,
                    &base.bytes,
                    store,
                    options.now,
                )?,
                kind: ResourceKind::File,
                mode: file.after_mode,
            });
        }
        if file.kind == ChangeKind::Renamed {
            let old_path = file
                .old_path
                .as_deref()
                .ok_or_else(|| format!("rename missing old path: {}", file.path))?;
            plans.push(PlannedWrite {
                path: old_path.to_string(),
                before: read_entry(workspace_root, old_path)?,
                after: None,
            });
        }
        plans.push(PlannedWrite {
            path: file.path.clone(),
            before: read_entry(workspace_root, &file.path)?,
            after: desired,
        });
    }
    let retained = persist_plan_blobs(store, &plans, options.now, options.allow_irreversible)?;
    patch.record_inverse_retention(retained);
    let mut captured_patch = patch.clone();
    fill_applied_patch(
        scratch_root,
        store,
        &mut captured_patch,
        &plans,
        &effective_selection,
        options.revision,
        options.now,
    )?;
    let capture = prepare_capture(
        PreflightContext {
            workspace_root,
            scratch_root,
            store,
            now: options.now,
        },
        &captured_patch,
        &plans,
        &effective_selection,
        options.revision,
        "force",
    );
    if let Err(failure) = commit_plans(workspace_root, &plans) {
        finish_failed_capture(store, capture.as_deref(), &failure);
        return Err(failure.to_string());
    }
    *patch = captured_patch;
    finish_capture(store, capture.as_deref());
    Ok(ApplyOutcome {
        state: PatchState::Applied,
        revision: options.revision,
        conflicts: Vec::new(),
    })
}

fn persist_plan_blobs(
    store: &mut WorkspaceStore,
    plans: &[PlannedWrite],
    now: i64,
    allow_irreversible: bool,
) -> Result<bool, String> {
    let mut reversible = true;
    for entry in plans
        .iter()
        .flat_map(|plan| [plan.before.as_ref(), plan.after.as_ref()])
        .flatten()
    {
        if let Err(error) = store.put_blob(&hash(&entry.bytes), &entry.bytes, now) {
            if allow_irreversible && error.starts_with("task workspace ledger capacity exceeded:") {
                reversible = false;
            } else {
                return Err(error);
            }
        }
    }
    Ok(reversible)
}

fn fill_applied_patch(
    scratch_root: &Path,
    store: &mut WorkspaceStore,
    patch: &mut PatchSet,
    plans: &[PlannedWrite],
    selection: &[PatchSelection],
    revision: u64,
    now: i64,
) -> Result<(), String> {
    let mut coverage_by_path: HashMap<String, AppliedFileCoverage> = patch
        .files
        .iter()
        .map(|file| (file.path.clone(), applied_hunks_for_file(patch, file)))
        .collect();

    for item in selection {
        let Some(file) = patch.files.iter().find(|f| f.path == item.path) else {
            continue;
        };
        if item.hunk_ids.is_empty() || file.hunks.is_empty() {
            coverage_by_path.insert(file.path.clone(), AppliedFileCoverage::Full);
        } else {
            let mut merged_set: HashSet<String> = match coverage_by_path.get(&file.path) {
                Some(AppliedFileCoverage::Full) => {
                    file.hunks.iter().map(|h| h.id.clone()).collect()
                }
                Some(AppliedFileCoverage::Partial(ids)) => ids.iter().cloned().collect(),
                _ => HashSet::new(),
            };
            merged_set.extend(item.hunk_ids.iter().cloned());
            let ordered: Vec<String> = file
                .hunks
                .iter()
                .filter(|h| merged_set.contains(&h.id))
                .map(|h| h.id.clone())
                .collect();
            let next = if ordered.len() == file.hunks.len() {
                AppliedFileCoverage::Full
            } else {
                AppliedFileCoverage::Partial(ordered)
            };
            coverage_by_path.insert(file.path.clone(), next);
        }
    }

    // Preserve earlier applied files and their original `before_apply_*`
    // inverse records. On sequential hunk apply onto an already
    // applied file, reconstruct pure `before_apply + applied_hunks` so
    // interleaved manual user edits `U` are never folded into `after_apply_hash`
    // and silently lost on a later Undo (R1-P1 #1).
    for plan in plans {
        let after_kind = plan.after.as_ref().map(|v| v.kind);
        let after_mode = plan.after.as_ref().and_then(|v| v.mode);
        let mut after_apply_hash = plan.after.as_ref().map(|v| hash(&v.bytes));
        let mut binary = plan
            .after
            .as_ref()
            .or(plan.before.as_ref())
            .is_some_and(|v| detect_binary(&v.bytes));
        if let Some(existing) = patch
            .applied_files
            .iter_mut()
            .find(|candidate| candidate.path == plan.path)
        {
            if let Some(file) = patch.files.iter().find(|f| f.path == plan.path) {
                let target_hunks: Vec<String> = match coverage_by_path.get(&file.path) {
                    Some(AppliedFileCoverage::Full) => {
                        file.hunks.iter().map(|h| h.id.clone()).collect()
                    }
                    Some(AppliedFileCoverage::Partial(ids)) => ids.clone(),
                    _ => Vec::new(),
                };
                if !file.binary && file.resource_kind == ResourceKind::File && !target_hunks.is_empty()
                {
                    if let Some(pure_bytes) = pure_applied_bytes_for_hunks(
                        scratch_root,
                        store,
                        file,
                        existing.before_apply_hash.as_deref(),
                        &target_hunks,
                        now,
                    )? {
                        let pure_hash = hash(&pure_bytes);
                        if store.put_blob(&pure_hash, &pure_bytes, now).is_ok() {
                            after_apply_hash = Some(pure_hash);
                            binary = detect_binary(&pure_bytes);
                        }
                    }
                }
            }
            existing.after_apply_hash = after_apply_hash;
            existing.after_kind = after_kind;
            // R2A-2: keep `after_mode` pure from stored modes so an interleaved
            // user `chmod` is never absorbed into the inverse baseline.
            existing.after_mode = if let Some(file) = patch.files.iter().find(|f| f.path == plan.path) {
                merge_mode(existing.before_mode, file.before_mode, file.after_mode)
                    .ok()
                    .flatten()
                    .or(file.after_mode)
            } else {
                after_mode
            };
            existing.binary = binary;
        } else {
            patch.applied_files.push(AppliedFile {
                path: plan.path.clone(),
                before_apply_hash: plan.before.as_ref().map(|v| hash(&v.bytes)),
                after_apply_hash,
                before_kind: plan.before.as_ref().map(|v| v.kind),
                after_kind,
                before_mode: plan.before.as_ref().and_then(|v| v.mode),
                after_mode,
                binary,
            });
        }
    }

    normalize_applied_selection(patch, &coverage_by_path);
    patch.state = PatchState::Applied;
    patch.applied_revision = Some(revision);
    patch.conflict_operation = None;
    patch.conflict_selection.clear();
    Ok(())
}

fn finish_capture(store: &mut WorkspaceStore, key: Option<&str>) {
    if let Some(key) = key {
        if let Err(error) = crate::provenance::capture::record_applied_patch(store, key) {
            crate::provenance::capture::warn_gap(store, key, &error);
        }
    }
}

fn finish_failed_capture(store: &mut WorkspaceStore, key: Option<&str>, failure: &CommitFailure) {
    if let Some(key) = key {
        crate::provenance::capture::warn_gap(store, key, &failure.to_string());
        // A reported write failure may have attempted compensation, and one
        // that could not restore a path leaves residual bytes behind. Never
        // turn those into an adoption on a later recovery pass: the mutation
        // is aborted either way, and the unrestored paths travel in the error
        // and the gap record. The before bytes stay in the blob store.
        let _ = store.provenance().abort_mutation(key, false);
    }
}

fn prepare_capture(context: PreflightContext<'_>, patch: &PatchSet,
    plans: &[PlannedWrite], selection: &[PatchSelection], revision: u64, kind: &str) -> Option<String> {
    let PreflightContext { workspace_root: root_path, scratch_root: scratch, store, now } = context;
    use crate::provenance::{capture, content_hash, MappingEvidence};
    let selection_hash = content_hash(serde_json::to_string(selection).unwrap_or_default().as_bytes());
    let key = format!("{kind}:{}:{}:{revision}:{selection_hash}", patch.run_id, patch.created_at);
    let mut attempt = || -> Result<String, String> {
        let root = capture::working_root(store, root_path)?;
        let source = capture::run_source(store, &root, patch, None)?;
        let unknown = capture::unknown_source(store, &root)?;
        let mut paths = Vec::new();
        for plan in plans {
            // A rename is one identity transition, not a delete plus a new file.
            let rename = if kind == "undo" {
                patch.files.iter().find(|f| f.old_path.as_deref() == Some(&plan.path) && f.kind == ChangeKind::Renamed)
            } else {
                patch.files.iter().find(|f| f.path == plan.path && f.kind == ChangeKind::Renamed)
            };
            let old_path = rename.map(|f| if kind == "undo" { f.path.clone() } else { f.old_path.clone().unwrap_or_default() });
            if plan.after.is_none() && patch.files.iter().any(|f| f.kind == ChangeKind::Renamed &&
                (if kind == "undo" { f.path == plan.path } else { f.old_path.as_deref() == Some(&plan.path) })) { continue; }
            let before = old_path.as_ref().and_then(|old| plans.iter().find(|p| &p.path == old)).unwrap_or(plan).before.as_ref().map(|v| v.bytes.clone());
            let after = plan.after.as_ref().map(|v| v.bytes.clone());
            let current = before.as_deref().unwrap_or_default();
            let actual = after.as_deref().unwrap_or_default();
            let segments = if kind == "undo" {
                let intent = capture::applied_intent_for_path(store, patch, &root.root_id, &plan.path)?
                    .ok_or("missing persisted inverse provenance")?;
                let current_segments = capture::map_before(store, &root, old_path.as_deref().unwrap_or(&plan.path), current, now)?;
                capture::undo_map(store, &intent, &plan.path, capture::MappedContent { bytes: current, segments: &current_segments }, actual, &unknown, now)?
            } else {
                let file = patch.files.iter().find(|f| f.path == plan.path).ok_or("missing captured patch file")?;
                let baseline = file.before_hash.as_ref().map(|h| store.get_blob(h, now)).transpose()?.unwrap_or_default();
                let output = file.after_hash.as_ref().map(|h| store.get_blob(h, now)).transpose()?;
                let receipt = store.provenance().matching_tool_mutation_receipt(&patch.run_id, &file.path,
                    file.before_hash.as_ref().map(|_| content_hash(&baseline)).as_deref(), output.as_ref().map(|b| content_hash(b)).as_deref()).map_err(|e| e.to_string())?;
                let line_source = capture::run_source(store, &root, patch, receipt.as_ref().map(|r| r.tool_call_id.as_str()))?;
                let current_segments = capture::map_before(store, &root, old_path.as_deref().unwrap_or(&plan.path), current, now)?;
                let ids = selection.iter().find(|s| s.path == file.path).map(|s| s.hunk_ids.as_slice()).unwrap_or_default();
                let patches = if file.hunks.is_empty() && !file.binary {
                    vec![unified_diff(scratch, &file.path, file.before_hash.as_ref().map(|_| baseline.as_slice()), output.as_deref())?]
                } else {
                    file.hunks.iter().filter(|h| ids.is_empty() || ids.contains(&h.id)).map(|h|
                        store.get_blob(&h.forward_patch_hash, now).and_then(|b| String::from_utf8(b).map_err(|e| e.to_string()))).collect::<Result<Vec<_>, _>>()?
                };
                if after.is_none() {
                    vec![]
                } else if file.binary && actual != current {
                    vec![crate::line_map::Segment { start_line: 1, end_line: 2, provenance_id: line_source, mapping_evidence: MappingEvidence::Exact }]
                } else {
                    crate::line_map::map_selected_hunks(&baseline, &patches.iter().map(String::as_str).collect::<Vec<_>>(), current, actual, &current_segments, &line_source, &unknown).map_err(|e| e.to_string())?.segments
                }
            };
            paths.push(capture::CapturePath { path: plan.path.clone(), old_path, before, after, segments: Some(segments) });
        }
        let adoptions = capture::cumulative_adoption_units(patch, &source, selection, kind == "undo");
        capture::prepare(store, &root, capture::CaptureOperation { key: &key, kind, now }, &paths, &adoptions, capture::Verification::Disk { root: root.canonical_root.clone() }, Some(patch))
    };
    match attempt() {
        Ok(key) => Some(key),
        Err(error) => { capture::warn_gap(store, &key, &error); None }
    }
}

pub fn keep_current(patch: &mut PatchSet, revision: u64) -> Result<ApplyOutcome, String> {
    if patch.state != PatchState::Conflict {
        return Err(format!("patch set is not conflicted: {:?}", patch.state));
    }
    let was_undo = patch.conflict_operation == Some(ConflictOperation::Undo);
    patch.conflict_operation = None;
    patch.conflict_selection.clear();
    if was_undo {
        patch.state = if patch.applied_files.is_empty() {
            PatchState::Reverted
        } else {
            PatchState::Applied
        };
    } else if patch.applied_files.is_empty() {
        patch.state = PatchState::Reverted;
        patch.applied_selection.clear();
        patch.applied_selection_known = true;
    } else {
        patch.state = PatchState::Applied;
    }
    Ok(ApplyOutcome {
        state: patch.state,
        revision,
        conflicts: Vec::new(),
    })
}

fn selected_paths(selection: &[PatchSelection]) -> Result<Option<HashSet<String>>, String> {
    if selection.is_empty() {
        return Ok(None);
    }
    let mut paths = HashSet::new();
    for item in selection {
        if item.path.is_empty() || !paths.insert(item.path.clone()) {
            return Err(format!(
                "invalid or duplicate patch selection: {}",
                item.path
            ));
        }
    }
    Ok(Some(paths))
}

fn preflight_patch_file(
    context: &mut PreflightContext<'_>,
    file: &PatchFile,
    hunk_ids: &[String],
    plans: &mut Vec<PlannedWrite>,
    conflicts: &mut Vec<PatchConflict>,
) -> Result<(), String> {
    if file.kind == ChangeKind::Renamed {
        let old_path = file
            .old_path
            .as_deref()
            .ok_or_else(|| format!("rename missing old path: {}", file.path))?;
        let old_current = read_entry(context.workspace_root, old_path)?;
        let old_base = payload_from_store(
            context.store,
            file.before_hash.as_deref(),
            Some(file.resource_kind),
            file.before_mode,
            context.now,
        )?;
        if !same_entry(old_current.as_ref(), old_base.as_ref()) {
            conflicts.push(PatchConflict {
                path: old_path.to_string(),
                reason: "rename source changed after the task started".into(),
            });
            return Ok(());
        }
        if read_entry(context.workspace_root, &file.path)?.is_some() {
            conflicts.push(PatchConflict {
                path: file.path.clone(),
                reason: "rename destination already exists".into(),
            });
            return Ok(());
        }
        let desired = payload_from_store(
            context.store,
            file.after_hash.as_deref(),
            Some(file.resource_kind),
            file.after_mode,
            context.now,
        )?;
        plans.push(PlannedWrite {
            path: old_path.to_string(),
            before: old_current,
            after: None,
        });
        plans.push(PlannedWrite {
            path: file.path.clone(),
            before: None,
            after: desired,
        });
        return Ok(());
    }

    let current = read_entry(context.workspace_root, &file.path)?;
    let base = payload_from_store(
        context.store,
        file.before_hash.as_deref(),
        Some(file.resource_kind),
        file.before_mode,
        context.now,
    )?;
    let mut desired = payload_from_store(
        context.store,
        file.after_hash.as_deref(),
        Some(file.resource_kind),
        file.after_mode,
        context.now,
    )?;
    if !hunk_ids.is_empty() {
        if file.kind != ChangeKind::Modified
            || file.binary
            || file.resource_kind != ResourceKind::File
        {
            return Err(format!(
                "resource does not support hunk selection: {}",
                file.path
            ));
        }
        let base_payload = base
            .as_ref()
            .ok_or_else(|| format!("hunk selection missing baseline: {}", file.path))?;
        let complete = verify_stored_hunks_integrity(
            context.scratch_root,
            file,
            &base_payload.bytes,
            context.store,
            context.now,
        )?;
        let all_ids = file.hunks.iter().map(|hunk| hunk.id.clone()).collect::<Vec<_>>();
        let bytes = if hunk_ids == all_ids {
            complete
        } else {
            apply_selected_hunks(
                context.scratch_root,
                file,
                hunk_ids,
                &base_payload.bytes,
                context.store,
                context.now,
            )?
        };
        desired = Some(EntryPayload {
            bytes,
            kind: ResourceKind::File,
            mode: file.after_mode,
        });
    }
    match merge_entry(
        context.scratch_root,
        &file.path,
        current.clone(),
        base,
        desired,
        file.binary || file.resource_kind == ResourceKind::Symlink,
    )? {
        MergeResult::Ready(after) => plans.push(PlannedWrite {
            path: file.path.clone(),
            before: current,
            after,
        }),
        MergeResult::Conflict(reason) => conflicts.push(PatchConflict {
            path: file.path.clone(),
            reason,
        }),
    }
    Ok(())
}

fn verify_stored_hunks_integrity(
    scratch_root: &Path,
    file: &PatchFile,
    base_bytes: &[u8],
    store: &mut WorkspaceStore,
    now: i64,
) -> Result<Vec<u8>, String> {
    let all_ids = file
        .hunks
        .iter()
        .map(|hunk| hunk.id.clone())
        .collect::<Vec<_>>();
    let complete = apply_selected_hunks(scratch_root, file, &all_ids, base_bytes, store, now)
        .map_err(|error| format!("stored text patch integrity failure for {}: {error}", file.path))?;
    let expected = payload_from_store(
        store,
        file.after_hash.as_deref(),
        Some(file.resource_kind),
        file.after_mode,
        now,
    )?;
    if expected.as_ref().is_none_or(|desired| desired.bytes != complete) {
        return Err(format!(
            "stored text patch does not match retained content: {}",
            file.path
        ));
    }
    Ok(complete)
}

/// Observe an already-written Local directory without applying bytes again.
/// Its inverse is the captured baseline, never the post-run bytes currently
/// on disk. The shared undo engine then merges against later local edits.
pub(crate) fn mark_observed_applied(
    patch: &mut PatchSet,
    revision: u64,
    baseline: &crate::snapshot::WorkspaceSnapshot,
) {
    patch.applied_files.clear();
    for file in &patch.files {
        if let Some(old_path) = file
            .old_path
            .as_ref()
            .filter(|_| file.kind == ChangeKind::Renamed)
        {
            patch.applied_files.push(AppliedFile {
                path: old_path.clone(),
                before_apply_hash: file.before_hash.clone(),
                after_apply_hash: None,
                before_kind: baseline
                    .entries
                    .get(old_path)
                    .map(|entry| match entry.kind {
                        crate::snapshot::EntryKind::File => ResourceKind::File,
                        crate::snapshot::EntryKind::Symlink => ResourceKind::Symlink,
                    }),
                after_kind: None,
                before_mode: file.before_mode,
                after_mode: None,
                binary: file.binary,
            });
        }
        let renamed = file.kind == ChangeKind::Renamed;
        patch.applied_files.push(AppliedFile {
            path: file.path.clone(),
            before_apply_hash: if renamed {
                None
            } else {
                file.before_hash.clone()
            },
            after_apply_hash: file.after_hash.clone(),
            before_kind: (!renamed)
                .then(|| baseline.entries.get(&file.path))
                .flatten()
                .map(|entry| match entry.kind {
                    crate::snapshot::EntryKind::File => ResourceKind::File,
                    crate::snapshot::EntryKind::Symlink => ResourceKind::Symlink,
                }),
            after_kind: file.after_hash.as_ref().map(|_| file.resource_kind),
            before_mode: if renamed { None } else { file.before_mode },
            after_mode: file.after_mode,
            binary: file.binary,
        });
    }
    patch.state = PatchState::Applied;
    patch.applied_revision = Some(revision);
    patch.applied_selection.clear();
    patch.applied_selection_known = true;
}
/// Persist the already-observed operation through the same intent/verification
/// path as an apply. No bytes are written, and unproven line origins remain
/// unknown. This gives Undo the durable before-map it uses for later edits.
pub(crate) fn record_observed_applied(
    store: &mut WorkspaceStore,
    patch: &PatchSet,
    workspace_root: &Path,
    now: i64,
) -> Result<(), String> {
    use crate::provenance::{capture, AdoptionState};
    let root = capture::working_root(store, workspace_root)?;
    let source = capture::run_source(store, &root, patch, None)?;
    let mut paths = Vec::with_capacity(patch.files.len());
    for file in &patch.files {
        paths.push(capture::CapturePath {
            path: file.path.clone(), old_path: file.old_path.clone(),
            before: file.before_hash.as_deref().map(|hash| store.get_blob(hash, now)).transpose()?,
            after: file.after_hash.as_deref().map(|hash| store.get_blob(hash, now)).transpose()?,
            segments: None,
        });
    }
    let key = format!("observe:{}:{}:{}", patch.run_id, patch.created_at, patch.applied_revision.unwrap_or_default());
    capture::prepare(store, &root, capture::CaptureOperation { key: &key, kind: "apply", now },
        &paths, &capture::adoption_units(patch, &source, &[], AdoptionState::Applied),
        capture::Verification::Disk { root: root.canonical_root.clone() }, Some(patch))?;
    capture::record_applied_patch(store, &key)
}

fn build_hunks(
    change: &ResourceChange,
    store: &mut WorkspaceStore,
    scratch_root: &Path,
    now: i64,
) -> Result<(Vec<PatchHunk>, bool), String> {
    let before = change
        .before_hash
        .as_deref()
        .map(|hash| store.get_blob(hash, now))
        .transpose()?;
    let after = change
        .hash
        .as_deref()
        .map(|hash| store.get_blob(hash, now))
        .transpose()?;
    // Git-backed baselines may carry extension-only hints. The complete
    // retained payloads decide whether generating a UTF-8 patch is safe.
    if before.as_deref().is_some_and(detect_binary) || after.as_deref().is_some_and(detect_binary) {
        return Ok((Vec::new(), true));
    }
    // Modes, empty-file creation/deletion, and pure renames are still real
    // changes, but cannot have textual hunks when their bytes are identical.
    if before.as_deref().unwrap_or_default() == after.as_deref().unwrap_or_default() {
        return Ok((Vec::new(), false));
    }
    let forward = unified_diff(
        scratch_root,
        &change.path,
        before.as_deref(),
        after.as_deref(),
    )?;
    let inverse = unified_diff(
        scratch_root,
        &change.path,
        after.as_deref(),
        before.as_deref(),
    )?;
    let forward = split_patch_hunks(&forward)?;
    let inverse = split_patch_hunks(&inverse)?;
    if forward.len() != inverse.len() {
        return Err(format!("forward/inverse hunk mismatch for {}", change.path));
    }
    let mut hunks = Vec::with_capacity(forward.len());
    for (index, ((header, forward), (_, inverse))) in forward.into_iter().zip(inverse).enumerate() {
        let (additions, deletions) = patch_line_counts(&forward);
        let forward_hash = hash(forward.as_bytes());
        let inverse_hash = hash(inverse.as_bytes());
        store.put_blob(&forward_hash, forward.as_bytes(), now)?;
        store.put_blob(&inverse_hash, inverse.as_bytes(), now)?;
        hunks.push(PatchHunk {
            id: format!("hunk:{}:{}", index + 1, &forward_hash[..12]),
            header,
            forward_patch_hash: forward_hash,
            inverse_patch_hash: inverse_hash,
            additions,
            deletions,
        });
    }
    Ok((hunks, false))
}

pub(crate) fn patch_line_counts(patch: &str) -> (u32, u32) {
    let mut additions = 0;
    let mut deletions = 0;
    let mut in_hunk = false;
    for line in patch.lines() {
        if line.starts_with("@@ ") {
            in_hunk = true;
            continue;
        }
        if !in_hunk {
            continue;
        }
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }
    (additions, deletions)
}

/// Git on files written to a scratch folder, where only their bytes may count.
/// Settings of the user or of a repository around the folder would change what
/// it reads and writes: Git for Windows turns `core.autocrlf` on, and a patch
/// then loses the line endings of the file it has to fit.
fn scratch_git(scratch: &Path) -> std::process::Command {
    let mut command = background_command("git");
    command
        .current_dir(scratch)
        .args(["-c", "core.autocrlf=false"])
        .args(["-c", "core.attributesFile=/dev/null"])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1");
    if let Some(parent) = scratch.parent() {
        command.env("GIT_CEILING_DIRECTORIES", parent);
    }
    command
}

pub(crate) fn unified_diff(
    scratch_root: &Path,
    rel_path: &str,
    before: Option<&[u8]>,
    after: Option<&[u8]>,
) -> Result<String, String> {
    let scratch = scratch_root.join(format!("diff-{}", Uuid::now_v7()));
    let old_path = scratch.join("old").join(rel_path);
    let new_path = scratch.join("new").join(rel_path);
    if let Some(parent) = old_path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create diff old: {error}"))?;
    }
    if let Some(parent) = new_path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create diff new: {error}"))?;
    }
    fs::write(&old_path, before.unwrap_or_default())
        .map_err(|error| format!("write diff old: {error}"))?;
    fs::write(&new_path, after.unwrap_or_default())
        .map_err(|error| format!("write diff new: {error}"))?;
    let old_arg = Path::new("old").join(rel_path);
    let new_arg = Path::new("new").join(rel_path);
    let output = scratch_git(&scratch)
        .args(["diff", "--no-index", "--binary", "--unified=3", "--"])
        .arg(&old_arg)
        .arg(&new_arg)
        .output()
        .map_err(|error| format!("start git diff for {rel_path}: {error}"));
    let _ = fs::remove_dir_all(&scratch);
    let output = output?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err(format!(
            "git diff failed for {rel_path}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let patch = String::from_utf8(output.stdout)
        .map_err(|_| format!("git diff returned non-UTF-8 patch for {rel_path}"))?;
    // Rewrite structural paths only. Replacing scratch prefixes throughout
    // the patch also rewrites arbitrary source lines and corrupts the stored
    // forward/inverse patches consumed by partial application.
    let mut normalized = String::new();
    let mut in_hunk = false;
    for line in patch.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            in_hunk = true;
        }
        if in_hunk {
            normalized.push_str(line);
        } else if line.starts_with("diff --git ") {
            normalized.push_str(&format!(
                "diff --git {} {}\n",
                git_quote_path(&format!("a/{rel_path}")),
                git_quote_path(&format!("b/{rel_path}"))
            ));
        } else if line.starts_with("--- ") {
            normalized.push_str(&format!(
                "--- {}\n",
                before.map_or_else(
                    || "/dev/null".into(),
                    |_| git_quote_path(&format!("a/{rel_path}"))
                )
            ));
        } else if line.starts_with("+++ ") {
            normalized.push_str(&format!(
                "+++ {}\n",
                after.map_or_else(
                    || "/dev/null".into(),
                    |_| git_quote_path(&format!("b/{rel_path}"))
                )
            ));
        } else {
            normalized.push_str(line);
        }
    }
    Ok(normalized)
}

/// Quote file names using Git's C-style path grammar, including control and
/// non-ASCII bytes. The body of a patch must never pass through this function.
fn git_quote_path(path: &str) -> String {
    if path
        .bytes()
        .all(|byte| (b'!'..=b'~').contains(&byte) && byte != b'"' && byte != b'\\')
    {
        return path.to_string();
    }
    let mut quoted = String::from("\"");
    for byte in path.bytes() {
        match byte {
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            b'\t' => quoted.push_str("\\t"),
            b'\n' => quoted.push_str("\\n"),
            b'\r' => quoted.push_str("\\r"),
            b' '..=b'~' => quoted.push(char::from(byte)),
            _ => quoted.push_str(&format!("\\{byte:03o}")),
        }
    }
    quoted.push('"');
    quoted
}

/// A single canonical file header for the read surface. Stored hunks keep
/// their own headers so each remains independently applicable.
pub(crate) fn file_diff_header(file: &PatchFile) -> String {
    file_diff_header_with_body(file, !file.hunks.is_empty())
}

pub(crate) fn file_diff_header_with_body(file: &PatchFile, has_body: bool) -> String {
    let old_path = file.old_path.as_deref().unwrap_or(&file.path);
    let old = git_quote_path(&format!("a/{old_path}"));
    let new = git_quote_path(&format!("b/{}", file.path));
    let mut header = format!("diff --git {old} {new}\n");
    match file.kind {
        ChangeKind::Created => header.push_str(&format!(
            "new file mode {:06o}\n",
            file.after_mode.unwrap_or(0o100644)
        )),
        ChangeKind::Deleted => header.push_str(&format!(
            "deleted file mode {:06o}\n",
            file.before_mode.unwrap_or(0o100644)
        )),
        ChangeKind::Renamed => {
            if file.before_hash == file.after_hash {
                header.push_str("similarity index 100%\n");
            }
            header.push_str(&format!(
                "rename from {}\nrename to {}\n",
                git_quote_path(old_path),
                git_quote_path(&file.path)
            ));
        }
        ChangeKind::Modified => {}
    }
    if file.kind != ChangeKind::Created
        && file.kind != ChangeKind::Deleted
        && file.before_mode != file.after_mode
    {
        if let Some(mode) = file.before_mode {
            header.push_str(&format!("old mode {mode:06o}\n"));
        }
        if let Some(mode) = file.after_mode {
            header.push_str(&format!("new mode {mode:06o}\n"));
        }
    }
    if has_body {
        header.push_str(&format!(
            "--- {}\n+++ {}\n",
            if file.kind == ChangeKind::Created {
                "/dev/null"
            } else {
                &old
            },
            if file.kind == ChangeKind::Deleted {
                "/dev/null"
            } else {
                &new
            }
        ));
    }
    header
}

/// Render a canonical unified diff between a pre-conversation baseline entry
/// and the current on-disk entry for ADR-0267 session net changes.
pub(crate) fn net_unified_diff(
    scratch_root: &Path,
    rel_path: &str,
    kind: SessionNetFileKind,
    before: Option<&EntryPayload>,
    after: Option<&EntryPayload>,
) -> Result<String, String> {
    let before_bytes = before.map(|entry| entry.bytes.as_slice());
    let after_bytes = after.map(|entry| entry.bytes.as_slice());
    let has_byte_diff = before_bytes.unwrap_or_default() != after_bytes.unwrap_or_default();
    let diff = if has_byte_diff {
        unified_diff(scratch_root, rel_path, before_bytes, after_bytes)?
    } else {
        String::new()
    };
    let body = diff
        .split_inclusive('\n')
        .scan(0, |offset, line| {
            let at = *offset;
            *offset += line.len();
            Some((at, line))
        })
        .find_map(|(at, line)| line.starts_with("@@ ").then_some(at));
    let synthetic = PatchFile {
        path: rel_path.to_string(),
        old_path: None,
        kind: match kind {
            SessionNetFileKind::Created => ChangeKind::Created,
            SessionNetFileKind::Modified => ChangeKind::Modified,
            SessionNetFileKind::Deleted => ChangeKind::Deleted,
        },
        origin: ContributionOrigin::Unknown,
        resource_kind: ResourceKind::File,
        before_hash: None,
        after_hash: None,
        before_mode: before.and_then(|entry| entry.mode),
        after_mode: after.and_then(|entry| entry.mode),
        binary: false,
        hunks: Vec::new(),
    };
    let mut view = file_diff_header_with_body(&synthetic, body.is_some());
    if let Some(body) = body {
        view.push_str(&diff[body..]);
        if !view.ends_with('\n') {
            view.push('\n');
        }
    }
    Ok(view)
}

fn split_patch_hunks(patch: &str) -> Result<Vec<(String, String)>, String> {
    let lines = patch.split_inclusive('\n').collect::<Vec<_>>();
    let first_hunk = lines
        .iter()
        .position(|line| line.starts_with("@@ "))
        .ok_or_else(|| "text diff did not contain a hunk".to_string())?;
    let prefix = lines[..first_hunk].concat();
    let mut out = Vec::new();
    let mut index = first_hunk;
    while index < lines.len() {
        let start = index;
        index += 1;
        while index < lines.len() && !lines[index].starts_with("@@ ") {
            index += 1;
        }
        let header = lines[start].trim_end().to_string();
        out.push((
            header,
            format!("{}{}", prefix, lines[start..index].concat()),
        ));
    }
    Ok(out)
}

fn apply_selected_hunks(
    scratch_root: &Path,
    file: &PatchFile,
    hunk_ids: &[String],
    baseline: &[u8],
    store: &mut WorkspaceStore,
    now: i64,
) -> Result<Vec<u8>, String> {
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    for hunk_id in hunk_ids {
        if !seen.insert(hunk_id) {
            return Err(format!("duplicate hunk selection: {hunk_id}"));
        }
        let hunk = file
            .hunks
            .iter()
            .find(|hunk| &hunk.id == hunk_id)
            .ok_or_else(|| format!("unknown hunk {hunk_id} for {}", file.path))?;
        let patch = store.get_blob(&hunk.forward_patch_hash, now)?;
        selected
            .push(String::from_utf8(patch).map_err(|_| "stored patch is not UTF-8".to_string())?);
    }
    let combined = combine_hunk_patches(&selected)?;
    let scratch = scratch_root.join(format!("apply-hunks-{}", Uuid::now_v7()));
    let target = scratch.join(&file.path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create hunk scratch: {error}"))?;
    }
    fs::write(&target, baseline).map_err(|error| format!("write hunk baseline: {error}"))?;
    let patch_path = scratch.join("selected.patch");
    fs::write(&patch_path, combined).map_err(|error| format!("write selected patch: {error}"))?;
    let output = scratch_git(&scratch)
        .args(["apply", "--recount", "--unsafe-paths"])
        .arg(&patch_path)
        .output()
        .map_err(|error| format!("start git apply for {}: {error}", file.path));
    let result = match output {
        Ok(output) if output.status.success() => {
            fs::read(&target).map_err(|error| format!("read selected hunk result: {error}"))
        }
        Ok(output) => Err(format!(
            "selected hunks do not apply to {}: {}",
            file.path,
            String::from_utf8_lossy(&output.stderr).trim()
        )),
        Err(error) => Err(error),
    };
    let _ = fs::remove_dir_all(&scratch);
    result
}

fn combine_hunk_patches(patches: &[String]) -> Result<String, String> {
    let first = patches
        .first()
        .ok_or_else(|| "no hunks selected".to_string())?;
    let first_hunk = first
        .find("@@ ")
        .ok_or_else(|| "stored patch missing hunk".to_string())?;
    let mut combined = first[..first_hunk].to_string();
    for patch in patches {
        let hunk = patch
            .find("@@ ")
            .ok_or_else(|| "stored patch missing hunk".to_string())?;
        combined.push_str(&patch[hunk..]);
    }
    Ok(combined)
}

enum MergeResult {
    Ready(Option<EntryPayload>),
    Conflict(String),
}

fn merge_mode(
    current: Option<u32>,
    base: Option<u32>,
    desired: Option<u32>,
) -> Result<Option<u32>, String> {
    if current == desired {
        Ok(current)
    } else if current == base {
        Ok(desired)
    } else if desired == base {
        Ok(current)
    } else {
        Err("file permissions changed on both sides".into())
    }
}

fn merge_entry(
    scratch_root: &Path,
    rel_path: &str,
    current: Option<EntryPayload>,
    base: Option<EntryPayload>,
    desired: Option<EntryPayload>,
    binary: bool,
) -> Result<MergeResult, String> {
    match (current, base, desired) {
        (None, None, desired) => Ok(MergeResult::Ready(desired)),
        (Some(current), None, Some(desired)) if same_payload(&current, &desired) => {
            Ok(MergeResult::Ready(Some(current)))
        }
        (Some(_), None, Some(_)) => Ok(MergeResult::Conflict(
            "resource was created independently in the main workspace".into(),
        )),
        (None, Some(_), None) => Ok(MergeResult::Ready(None)),
        (Some(current), Some(base), None) if same_payload(&current, &base) => {
            Ok(MergeResult::Ready(None))
        }
        (Some(_), Some(_), None) => Ok(MergeResult::Conflict(
            "resource changed before task deletion could be applied".into(),
        )),
        (None, Some(_), Some(_)) => Ok(MergeResult::Conflict(
            "resource was deleted after the task started".into(),
        )),
        (Some(current), Some(base), Some(desired)) if same_payload(&current, &base) => {
            Ok(MergeResult::Ready(Some(desired)))
        }
        (Some(current), Some(_), Some(desired)) if same_payload(&current, &desired) => {
            Ok(MergeResult::Ready(Some(current)))
        }
        (Some(current), Some(base), Some(desired)) => {
            if current.kind != base.kind && desired.kind != base.kind && current.kind != desired.kind
            {
                return Ok(MergeResult::Conflict(
                    "resource kind changed on both sides".into(),
                ));
            }
            if current.kind != base.kind
                && (desired.bytes != base.bytes || desired.mode != base.mode)
            {
                return Ok(MergeResult::Conflict(
                    "resource kind changed in the main workspace".into(),
                ));
            }
            if desired.kind != base.kind
                && (current.bytes != base.bytes || current.mode != base.mode)
            {
                return Ok(MergeResult::Conflict(
                    "resource kind changed in the task workspace".into(),
                ));
            }
            let merged_kind = if current.kind != base.kind {
                current.kind
            } else {
                desired.kind
            };
            let merged_mode = match merge_mode(current.mode, base.mode, desired.mode) {
                Ok(mode) => mode,
                Err(reason) => return Ok(MergeResult::Conflict(reason)),
            };
            let merged_bytes = if current.bytes == desired.bytes {
                current.bytes
            } else if current.bytes == base.bytes {
                desired.bytes
            } else if desired.bytes == base.bytes {
                current.bytes
            } else if binary
                || current.kind == ResourceKind::Symlink
                || desired.kind == ResourceKind::Symlink
            {
                return Ok(MergeResult::Conflict(
                    "binary or symbolic-link resource changed on both sides".into(),
                ));
            } else {
                // R2A-1: always try `git merge-file` first. Only fall back to
                // pure line-boundary EOF-append / BOF-prepend when `desired`
                // edited strictly within `base`'s line count (no dual append/prepend
                // and no whole-file clear), preserving adjacent line-2 edit +
                // line-3 user append cleanly without masking dual-side conflicts.
                match merge_text(
                    scratch_root,
                    rel_path,
                    &current.bytes,
                    &base.bytes,
                    &desired.bytes,
                )? {
                    Some(bytes) => bytes,
                    None => {
                        // R3-7: allow boundary-adjacent fallback ONLY for a
                        // single-boundary in-place line edit (every line before
                        // the last line matches verbatim for EOF append, or
                        // every line after the first line matches verbatim for
                        // BOF prepend), closing balanced delete+append conflicts.
                        let mut eof_in_place = false;
                        if !base.bytes.is_empty()
                            && !desired.bytes.is_empty()
                            && base.bytes.ends_with(b"\n")
                            && desired.bytes.ends_with(b"\n")
                            && current.bytes.starts_with(&base.bytes)
                            && !desired.bytes.starts_with(&base.bytes)
                        {
                            let base_body = &base.bytes[..base.bytes.len() - 1];
                            let desired_body = &desired.bytes[..desired.bytes.len() - 1];
                            let base_prefix = base_body
                                .iter()
                                .rposition(|&b| b == b'\n')
                                .map(|i| &base_body[..=i])
                                .unwrap_or(&[]);
                            let desired_prefix = desired_body
                                .iter()
                                .rposition(|&b| b == b'\n')
                                .map(|i| &desired_body[..=i])
                                .unwrap_or(&[]);
                            eof_in_place = base_prefix == desired_prefix;
                        }
                        let mut bof_in_place = false;
                        if !eof_in_place
                            && !base.bytes.is_empty()
                            && !desired.bytes.is_empty()
                            && current.bytes.ends_with(&base.bytes)
                            && current.bytes[..current.bytes.len() - base.bytes.len()]
                                .ends_with(b"\n")
                            && !desired.bytes.ends_with(&base.bytes)
                        {
                            let base_suffix = base
                                .bytes
                                .iter()
                                .position(|&b| b == b'\n')
                                .map(|i| &base.bytes[i..])
                                .unwrap_or(&[]);
                            let desired_suffix = desired
                                .bytes
                                .iter()
                                .position(|&b| b == b'\n')
                                .map(|i| &desired.bytes[i..])
                                .unwrap_or(&[]);
                            bof_in_place = base_suffix == desired_suffix;
                        }
                        if eof_in_place {
                            let mut bytes = desired.bytes;
                            bytes.extend_from_slice(&current.bytes[base.bytes.len()..]);
                            bytes
                        } else if bof_in_place {
                            let mut bytes =
                                current.bytes[..current.bytes.len() - base.bytes.len()].to_vec();
                            bytes.extend_from_slice(&desired.bytes);
                            bytes
                        } else {
                            return Ok(MergeResult::Conflict(
                                "text changed in overlapping hunks".into(),
                            ));
                        }
                    }
                }
            };
            Ok(MergeResult::Ready(Some(EntryPayload {
                bytes: merged_bytes,
                kind: merged_kind,
                mode: merged_mode,
            })))
        }
        (Some(_), None, None) => Ok(MergeResult::Conflict(
            "resource exists but neither task baseline nor result contains it".into(),
        )),
    }
}

fn merge_text(
    scratch_root: &Path,
    rel_path: &str,
    current: &[u8],
    base: &[u8],
    desired: &[u8],
) -> Result<Option<Vec<u8>>, String> {
    let scratch = scratch_root.join(format!("merge-{}", Uuid::now_v7()));
    fs::create_dir_all(&scratch)
        .map_err(|error| format!("create merge scratch {}: {error}", scratch.display()))?;
    let current_path = scratch.join("current");
    let base_path = scratch.join("base");
    let desired_path = scratch.join("desired");
    fs::write(&current_path, current).map_err(|error| format!("write merge current: {error}"))?;
    fs::write(&base_path, base).map_err(|error| format!("write merge base: {error}"))?;
    fs::write(&desired_path, desired).map_err(|error| format!("write merge desired: {error}"))?;
    let output = background_command("git")
        .args(["merge-file", "-p"])
        .arg(&current_path)
        .arg(&base_path)
        .arg(&desired_path)
        .output()
        .map_err(|error| format!("start git merge-file for {rel_path}: {error}"));
    let _ = fs::remove_dir_all(&scratch);
    let output = output?;
    match output.status.code() {
        Some(0) => Ok(Some(output.stdout)),
        // `git merge-file` exits with the conflict count (1..=127) when
        // regions conflict, and negative (255 / >= 128 on POSIX) on failure.
        Some(1..=127) => Ok(None),
        _ => Err(format!(
            "git merge-file failed for {rel_path}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )),
    }
}

fn payload_from_store(
    store: &mut WorkspaceStore,
    hash: Option<&str>,
    kind: Option<ResourceKind>,
    mode: Option<u32>,
    now: i64,
) -> Result<Option<EntryPayload>, String> {
    let Some(hash) = hash else {
        return Ok(None);
    };
    Ok(Some(EntryPayload {
        bytes: store.get_blob(hash, now)?,
        kind: kind.unwrap_or(ResourceKind::File),
        mode,
    }))
}

fn read_entry(root: &Path, rel_path: &str) -> Result<Option<EntryPayload>, String> {
    let target = confined_target(root, rel_path)?;
    let metadata = match fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("stat {}: {error}", target.display())),
    };
    if metadata.file_type().is_symlink() {
        let link = fs::read_link(&target)
            .map_err(|error| format!("read link {}: {error}", target.display()))?;
        return Ok(Some(EntryPayload {
            bytes: link.to_string_lossy().as_bytes().to_vec(),
            kind: ResourceKind::Symlink,
            mode: file_mode(&target),
        }));
    }
    if !metadata.is_file() {
        return Err(format!("task patch target is not a file: {rel_path}"));
    }
    Ok(Some(EntryPayload {
        bytes: fs::read(&target).map_err(|error| format!("read {}: {error}", target.display()))?,
        kind: ResourceKind::File,
        mode: file_mode(&target),
    }))
}

/// Read the current on-disk entry for ADR-0267 net-change comparison.
/// Unlike `read_entry`, a path replaced on disk by a directory counts as
/// absent (`None`) rather than aborting the whole session listing.
pub(crate) fn read_entry_for_net(
    root: &Path,
    rel_path: &str,
) -> Result<Option<EntryPayload>, String> {
    let target = confined_target(root, rel_path)?;
    let metadata = match fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("stat {}: {error}", target.display())),
    };
    if metadata.file_type().is_symlink() {
        let link = fs::read_link(&target)
            .map_err(|error| format!("read link {}: {error}", target.display()))?;
        return Ok(Some(EntryPayload {
            bytes: link.to_string_lossy().as_bytes().to_vec(),
            kind: ResourceKind::Symlink,
            mode: file_mode(&target),
        }));
    }
    if metadata.is_dir() {
        return Ok(None);
    }
    if !metadata.is_file() {
        return Err(format!("task patch target is not a file: {rel_path}"));
    }
    Ok(Some(EntryPayload {
        bytes: fs::read(&target).map_err(|error| format!("read {}: {error}", target.display()))?,
        kind: ResourceKind::File,
        mode: file_mode(&target),
    }))
}

/// Why a set of planned writes did not all land.
#[derive(Debug)]
struct CommitFailure {
    /// The plan that could not be written, and why.
    failed: (String, String),
    /// Earlier plans whose previous content could not be put back, each with
    /// its error. Empty when the directory is as it was before the commit.
    unrestored: Vec<(String, String)>,
}

impl std::fmt::Display for CommitFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (path, error) = &self.failed;
        write!(formatter, "atomic task patch failed at {path}: {error}")?;
        if self.unrestored.is_empty() {
            return Ok(());
        }
        write!(
            formatter,
            "; the directory is partly changed, could not restore"
        )?;
        for (path, error) in &self.unrestored {
            write!(formatter, " {path} ({error})")?;
        }
        Ok(())
    }
}

/// Write every plan, or put the directory back as it was.
///
/// `write_entry` leaves a path it could not write untouched, so the plan that
/// failed needs no repair; the ones before it are restored in reverse order. A
/// restore that fails is not swallowed: its path is reported as unrestored.
fn commit_plans(root: &Path, plans: &[PlannedWrite]) -> Result<(), CommitFailure> {
    for (index, plan) in plans.iter().enumerate() {
        let Err(error) = write_entry(root, &plan.path, plan.after.as_ref()) else {
            continue;
        };
        let mut unrestored = Vec::new();
        for done in plans[..index].iter().rev() {
            if let Err(error) = write_entry(root, &done.path, done.before.as_ref()) {
                unrestored.push((done.path.clone(), error));
            }
        }
        return Err(CommitFailure {
            failed: (plan.path.clone(), error),
            unrestored,
        });
    }
    Ok(())
}

/// Put `entry` at `rel_path`, or remove what is there when `entry` is `None`.
///
/// The new content is staged beside the target and renamed over it, so a
/// failure at any point leaves the path exactly as it was: the earlier content
/// is never removed first. A removal has nothing to stage and is one unlink.
fn write_entry(root: &Path, rel_path: &str, entry: Option<&EntryPayload>) -> Result<(), String> {
    let target = confined_target(root, rel_path)?;
    let existing = fs::symlink_metadata(&target).ok();
    if existing
        .as_ref()
        .is_some_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
    {
        return Err(format!("refusing to replace directory: {rel_path}"));
    }
    let Some(entry) = entry else {
        if existing.is_some() {
            fs::remove_file(&target)
                .map_err(|error| format!("remove {}: {error}", target.display()))?;
        }
        return Ok(());
    };
    let parent = target
        .parent()
        .ok_or_else(|| format!("invalid target path: {rel_path}"))?;
    fs::create_dir_all(parent).map_err(|error| format!("create {}: {error}", parent.display()))?;
    let canonical_root = root
        .canonicalize()
        .map_err(|error| format!("canonicalize root {}: {error}", root.display()))?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|error| format!("canonicalize parent {}: {error}", parent.display()))?;
    if !canonical_parent.starts_with(&canonical_root) {
        return Err(format!("path escapes workspace: {rel_path}"));
    }
    let staged = parent.join(format!(".cognia-write-{}", Uuid::now_v7()));
    let published = stage_entry(&staged, entry).and_then(|()| {
        failpoint::hit(failpoint::Stage::Publish)?;
        fs::rename(&staged, &target)
            .map_err(|error| format!("publish {}: {error}", target.display()))
    });
    if published.is_err() {
        // Best effort: the target is intact either way, and a leftover staged
        // file is noise, not damage.
        let _ = fs::remove_file(&staged);
    }
    published
}

/// Create the new entry under its staging name, complete with its mode.
fn stage_entry(staged: &Path, entry: &EntryPayload) -> Result<(), String> {
    failpoint::hit(failpoint::Stage::Stage)?;
    match entry.kind {
        ResourceKind::File => {
            fs::write(staged, &entry.bytes)
                .map_err(|error| format!("write temp {}: {error}", staged.display()))?;
            failpoint::hit(failpoint::Stage::Mode)?;
            apply_mode(staged, entry.mode)
        }
        ResourceKind::Symlink => create_symlink(staged, &entry.bytes),
    }
}

/// The workspace-relative path a patch entry may touch, or a refusal.
///
/// The lexical half — no `..`, no absolute path, no drive prefix — is the
/// obvious one. The second half exists because the lexical check alone was
/// evaded by a symlinked directory: `read_entry` would `fs::read` through it
/// and `write_entry` would `fs::remove_file` through it, both **before** the
/// canonical-parent check at the end of `write_entry` ever ran. A workspace
/// holding `vendor -> /some/other/tree` therefore let a patch entry for
/// `vendor/secret` read and delete a file outside the workspace.
///
/// [`crate::confine::parent_stays_inside_root`] resolves the deepest existing
/// ancestor first, so an escape is refused before any read, remove or create.
/// A symlink that stays inside the workspace is still ordinary here — pnpm
/// stores and vendored checkouts are full of them, and this apply path
/// predates the delegate's stricter no-symlink contract.
fn confined_target(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let relative = Path::new(rel_path);
    if relative.as_os_str().is_empty()
        || relative.is_absolute()
        || relative.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(format!("path escapes workspace: {rel_path}"));
    }
    crate::confine::parent_stays_inside_root(root, rel_path)?;
    Ok(root.join(relative))
}

fn same_entry(left: Option<&EntryPayload>, right: Option<&EntryPayload>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => same_payload(left, right),
        _ => false,
    }
}

fn same_payload(left: &EntryPayload, right: &EntryPayload) -> bool {
    left.kind == right.kind && left.bytes == right.bytes && left.mode == right.mode
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[cfg(unix)]
pub(crate) fn file_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    path.symlink_metadata()
        .ok()
        .map(|meta| meta.permissions().mode())
}

#[cfg(not(unix))]
pub(crate) fn file_mode(_path: &Path) -> Option<u32> {
    None
}

#[cfg(unix)]
pub(crate) fn apply_mode(path: &Path, mode: Option<u32>) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(mode) = mode {
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|error| format!("chmod {}: {error}", path.display()))?;
    }
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn apply_mode(_path: &Path, _mode: Option<u32>) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
pub(crate) fn create_symlink(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::unix::fs::symlink;
    let target =
        String::from_utf8(bytes.to_vec()).map_err(|_| "invalid symlink target".to_string())?;
    symlink(target, path).map_err(|error| format!("symlink {}: {error}", path.display()))
}

#[cfg(windows)]
pub(crate) fn create_symlink(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::windows::fs::symlink_file;
    let target =
        String::from_utf8(bytes.to_vec()).map_err(|_| "invalid symlink target".to_string())?;
    symlink_file(target, path).map_err(|error| format!("symlink {}: {error}", path.display()))
}

/// Test-only failure injection for the write path. A stage fails the n-th
/// time (counting from zero) this thread reaches it.
#[cfg(test)]
mod failpoint {
    use std::cell::RefCell;

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub(super) enum Stage {
        /// Before the new content is written beside the target.
        Stage,
        /// Before the staged file's mode is set.
        Mode,
        /// Before the staged entry is renamed onto the target.
        Publish,
    }

    thread_local! {
        static ARMED: RefCell<Vec<(Stage, usize)>> = const { RefCell::new(Vec::new()) };
        static SEEN: RefCell<Vec<Stage>> = const { RefCell::new(Vec::new()) };
    }

    /// Arm failures and forget earlier counts.
    pub(super) fn arm(failures: &[(Stage, usize)]) {
        ARMED.with(|armed| *armed.borrow_mut() = failures.to_vec());
        SEEN.with(|seen| seen.borrow_mut().clear());
    }

    pub(super) fn hit(stage: Stage) -> Result<(), String> {
        let nth = SEEN.with(|seen| {
            let mut seen = seen.borrow_mut();
            seen.push(stage);
            seen.iter().filter(|other| **other == stage).count() - 1
        });
        if ARMED.with(|armed| armed.borrow().contains(&(stage, nth))) {
            return Err(format!("injected failure at {stage:?} #{nth}"));
        }
        Ok(())
    }
}

#[cfg(not(test))]
mod failpoint {
    #[derive(Clone, Copy)]
    pub(super) enum Stage {
        Stage,
        Mode,
        Publish,
    }

    #[inline(always)]
    pub(super) fn hit(_stage: Stage) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn file(bytes: &[u8], mode: u32) -> Option<EntryPayload> {
        Some(EntryPayload {
            bytes: bytes.to_vec(),
            kind: ResourceKind::File,
            mode: Some(mode),
        })
    }

    fn replace(path: &str, before: &[u8], after: &[u8]) -> PlannedWrite {
        PlannedWrite {
            path: path.into(),
            before: file(before, 0o640),
            after: file(after, 0o600),
        }
    }

    #[cfg(unix)]
    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    fn seed(root: &Path, path: &str, bytes: &[u8]) {
        fs::write(root.join(path), bytes).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(root.join(path), fs::Permissions::from_mode(0o640)).unwrap();
        }
    }

    fn names(root: &Path) -> Vec<String> {
        let mut names = fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    const STAGES: [failpoint::Stage; 3] = [
        failpoint::Stage::Stage,
        failpoint::Stage::Mode,
        failpoint::Stage::Publish,
    ];

    #[cfg(unix)]
    #[test]
    fn a_write_that_fails_at_any_stage_leaves_the_original_file_as_it_was() {
        for stage in STAGES {
            let workspace = TempDir::new().unwrap();
            seed(workspace.path(), "a.txt", b"original");
            failpoint::arm(&[(stage, 0)]);
            let error = commit_plans(workspace.path(), &[replace("a.txt", b"original", b"new")])
                .unwrap_err();
            failpoint::arm(&[]);
            assert!(error.to_string().contains("a.txt"), "{stage:?}: {}", error);
            assert!(error.unrestored.is_empty(), "{stage:?}");
            assert_eq!(
                fs::read(workspace.path().join("a.txt")).unwrap(),
                b"original",
                "{stage:?}"
            );
            assert_eq!(mode_of(&workspace.path().join("a.txt")), 0o640, "{stage:?}");
            assert_eq!(
                names(workspace.path()),
                ["a.txt"],
                "{stage:?} left a staged file behind"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failure_on_the_second_file_restores_the_first_and_leaves_the_second() {
        for stage in STAGES {
            let workspace = TempDir::new().unwrap();
            seed(workspace.path(), "a.txt", b"a before");
            seed(workspace.path(), "b.txt", b"b before");
            failpoint::arm(&[(stage, 1)]);
            let error = commit_plans(
                workspace.path(),
                &[
                    replace("a.txt", b"a before", b"a after"),
                    replace("b.txt", b"b before", b"b after"),
                ],
            )
            .unwrap_err();
            failpoint::arm(&[]);
            assert!(error.to_string().contains("b.txt"), "{stage:?}: {}", error);
            assert!(error.unrestored.is_empty(), "{stage:?}");
            assert_eq!(
                fs::read(workspace.path().join("a.txt")).unwrap(),
                b"a before",
                "{stage:?}"
            );
            assert_eq!(mode_of(&workspace.path().join("a.txt")), 0o640, "{stage:?}");
            assert_eq!(
                fs::read(workspace.path().join("b.txt")).unwrap(),
                b"b before",
                "{stage:?}"
            );
            assert_eq!(names(workspace.path()), ["a.txt", "b.txt"], "{stage:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_rollback_that_fails_is_reported_with_the_paths_it_could_not_restore() {
        let workspace = TempDir::new().unwrap();
        for name in ["a.txt", "b.txt", "c.txt"] {
            seed(workspace.path(), name, b"before");
        }
        // a and b publish; c fails; restoring b works; restoring a fails.
        failpoint::arm(&[
            (failpoint::Stage::Publish, 2),
            (failpoint::Stage::Publish, 4),
        ]);
        let error = commit_plans(
            workspace.path(),
            &[
                replace("a.txt", b"before", b"after"),
                replace("b.txt", b"before", b"after"),
                replace("c.txt", b"before", b"after"),
            ],
        )
        .unwrap_err();
        failpoint::arm(&[]);
        assert_eq!(error.unrestored.len(), 1);
        assert_eq!(error.unrestored[0].0, "a.txt");
        let text = error.to_string();
        assert!(
            text.starts_with("atomic task patch failed at c.txt:"),
            "{text}"
        );
        assert!(
            text.contains("partly changed, could not restore a.txt ("),
            "{text}"
        );
        assert_eq!(fs::read(workspace.path().join("a.txt")).unwrap(), b"after");
        assert_eq!(fs::read(workspace.path().join("b.txt")).unwrap(), b"before");
        assert_eq!(fs::read(workspace.path().join("c.txt")).unwrap(), b"before");
        assert_eq!(names(workspace.path()), ["a.txt", "b.txt", "c.txt"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_that_cannot_be_staged_leaves_the_original_file() {
        let workspace = TempDir::new().unwrap();
        seed(workspace.path(), "link", b"original");
        let error = commit_plans(
            workspace.path(),
            &[PlannedWrite {
                path: "link".into(),
                before: file(b"original", 0o640),
                after: Some(EntryPayload {
                    bytes: vec![0xff, 0xfe],
                    kind: ResourceKind::Symlink,
                    mode: None,
                }),
            }],
        )
        .unwrap_err();
        assert!(error.to_string().contains("invalid symlink target"));
        assert_eq!(
            fs::read(workspace.path().join("link")).unwrap(),
            b"original"
        );
        assert_eq!(names(workspace.path()), ["link"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_write_replaces_a_file_with_a_symlink_and_a_symlink_with_a_file() {
        let workspace = TempDir::new().unwrap();
        seed(workspace.path(), "entry", b"file");
        let link = Some(EntryPayload {
            bytes: b"elsewhere".to_vec(),
            kind: ResourceKind::Symlink,
            mode: None,
        });
        write_entry(workspace.path(), "entry", link.as_ref()).unwrap();
        assert_eq!(
            fs::read_link(workspace.path().join("entry")).unwrap(),
            Path::new("elsewhere")
        );
        write_entry(
            workspace.path(),
            "entry",
            file(b"file again", 0o600).as_ref(),
        )
        .unwrap();
        assert!(!fs::symlink_metadata(workspace.path().join("entry"))
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            fs::read(workspace.path().join("entry")).unwrap(),
            b"file again"
        );
        assert_eq!(mode_of(&workspace.path().join("entry")), 0o600);
        write_entry(workspace.path(), "entry", None).unwrap();
        assert_eq!(names(workspace.path()), Vec::<String>::new());
    }

    #[test]
    fn turn_diff_payload_shaped_like_headers_is_counted_as_content() {
        let scratch = TempDir::new().unwrap();
        let patch = unified_diff(
            scratch.path(),
            "notes.txt",
            Some(b"-- old body\n"),
            Some(b"++ new body\n"),
        )
        .unwrap();
        assert_eq!(patch_line_counts(&patch), (1, 1));
        assert!(patch.contains("--- old body\n+++ new body\n"));
    }

    /// The repository around the scratch folder stands in for the settings of
    /// the user: Git for Windows is installed with `core.autocrlf` on.
    #[test]
    fn a_patch_fits_its_file_whatever_git_does_with_line_endings() {
        let data = TempDir::new().unwrap();
        let scratch = TempDir::new().unwrap();
        for args in [&["init", "-q"][..], &["config", "core.autocrlf", "true"]] {
            let git = background_command("git")
                .current_dir(scratch.path())
                .args(args)
                .status()
                .unwrap();
            assert!(git.success());
        }
        fs::write(scratch.path().join(".gitattributes"), "* text=auto\n").unwrap();
        let mut store = WorkspaceStore::open(data.path(), 1024 * 1024).unwrap();
        for (before, after) in [
            ("one\ntwo\n", "one\nTWO\n"),
            ("one\r\ntwo\r\n", "one\r\nTWO\r\n"),
            ("one\ntwo\n", "one\r\ntwo\r\n"),
            ("one\r\ntwo\n", "one\r\ntwo\nthree\r\n"),
        ] {
            let patch = unified_diff(
                scratch.path(),
                "docs/notes.txt",
                Some(before.as_bytes()),
                Some(after.as_bytes()),
            )
            .unwrap();
            let hunks = split_patch_hunks(&patch)
                .unwrap()
                .into_iter()
                .map(|(header, patch)| {
                    let id = hash(patch.as_bytes());
                    store.put_blob(&id, patch.as_bytes(), 1).unwrap();
                    PatchHunk {
                        id: id.clone(),
                        header,
                        forward_patch_hash: id.clone(),
                        inverse_patch_hash: id,
                        additions: 0,
                        deletions: 0,
                    }
                })
                .collect::<Vec<_>>();
            let ids = hunks.iter().map(|hunk| hunk.id.clone()).collect::<Vec<_>>();
            let file = PatchFile {
                path: "docs/notes.txt".into(),
                old_path: None,
                kind: ChangeKind::Modified,
                origin: ContributionOrigin::Unknown,
                resource_kind: ResourceKind::File,
                before_hash: None,
                after_hash: None,
                before_mode: None,
                after_mode: None,
                binary: false,
                hunks,
            };
            let applied = apply_selected_hunks(
                scratch.path(),
                &file,
                &ids,
                before.as_bytes(),
                &mut store,
                1,
            )
            .unwrap();
            assert_eq!(String::from_utf8(applied).unwrap(), after);
        }
    }

    #[test]
    fn provenance_apply_failed_compensation_never_adopts_residual_output() {
        use crate::provenance::{capture, MutationCommitState};
        let data = TempDir::new().unwrap();
        let workspace = TempDir::new().unwrap();
        let mut store = WorkspaceStore::open(data.path(), 1024 * 1024).unwrap();
        let root = capture::working_root(&mut store, workspace.path()).unwrap();
        let key = capture::prepare(&mut store, &root, capture::CaptureOperation { key: "failed-apply", kind: "apply", now: 1 }, &[capture::CapturePath {
            path: "result".into(), old_path: None, before: None,
            after: Some(b"residual agent output\n".to_vec()), segments: None,
        }], &[], capture::Verification::Disk { root: root.canonical_root.clone() }, None).unwrap();
        // A failed compensation can leave bytes matching the desired result;
        // those bytes alone do not turn a failed operation into an adoption.
        fs::write(workspace.path().join("result"), b"residual agent output\n").unwrap();
        finish_failed_capture(
            &mut store,
            Some(&key),
            &CommitFailure {
                failed: ("other".into(), "injected write failure".into()),
                unrestored: vec![("result".into(), "injected compensation failure".into())],
            },
        );
        capture::reconcile(&mut store).unwrap();
        assert_eq!(store.provenance().mutation(&key).unwrap().unwrap().state, MutationCommitState::Aborted);
        assert!(store.provenance().current_version(&root.root_id, "result").unwrap().is_none());
        let gaps: i64 = store.connection.query_row("SELECT count(*) FROM provenance_capture_gaps WHERE completeness='gap'", [], |r| r.get(0)).unwrap();
        assert_eq!(gaps, 1);
    }

    /// [ACC:DEL-05] A patch entry that reaches through a symlinked directory
    /// out of the workspace is refused at the filesystem layer — before the
    /// read, and before the `remove_file` that used to delete the host's file
    /// on its way to discovering the escape.
    #[cfg(unix)]
    #[test]
    fn a_patch_entry_cannot_read_or_delete_through_a_symlinked_directory() {
        let workspace = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("credentials");
        fs::write(&secret, "host secret").unwrap();
        std::os::unix::fs::symlink(outside.path(), workspace.path().join("vendor")).unwrap();

        let Err(read) = read_entry(workspace.path(), "vendor/credentials") else {
            panic!("reading through a symlinked directory must be refused");
        };
        assert!(read.contains("escapes workspace"), "{read}");

        let deleted = write_entry(workspace.path(), "vendor/credentials", None).unwrap_err();
        assert!(deleted.contains("escapes workspace"), "{deleted}");

        let created = write_entry(
            workspace.path(),
            "vendor/planted.txt",
            Some(&EntryPayload {
                bytes: b"planted".to_vec(),
                kind: ResourceKind::File,
                mode: None,
            }),
        )
        .unwrap_err();
        assert!(created.contains("escapes workspace"), "{created}");

        assert_eq!(fs::read_to_string(&secret).unwrap(), "host secret");
        assert!(!outside.path().join("planted.txt").exists());
    }

    /// The same rule leaves an ordinary in-workspace symlink alone: a patch
    /// may still write through `packages/app -> ../app`, which is what a
    /// pnpm store or a vendored checkout looks like.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_directory_inside_the_workspace_is_still_writable() {
        let workspace = TempDir::new().unwrap();
        fs::create_dir_all(workspace.path().join("real")).unwrap();
        std::os::unix::fs::symlink(
            workspace.path().join("real"),
            workspace.path().join("linked"),
        )
        .unwrap();

        write_entry(
            workspace.path(),
            "linked/file.txt",
            Some(&EntryPayload {
                bytes: b"inside".to_vec(),
                kind: ResourceKind::File,
                mode: None,
            }),
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(workspace.path().join("real/file.txt")).unwrap(),
            "inside"
        );
    }

    #[test]
    fn capacity_failure_requires_an_explicit_irreversible_override() {
        let data = TempDir::new().unwrap();
        let plans = vec![PlannedWrite {
            path: "result.bin".into(),
            before: Some(EntryPayload {
                bytes: vec![1, 2],
                kind: ResourceKind::File,
                mode: None,
            }),
            after: None,
        }];
        let mut blocked_store = WorkspaceStore::open(data.path(), 0).unwrap();
        let error = persist_plan_blobs(&mut blocked_store, &plans, 1, false).unwrap_err();
        assert!(error.starts_with("task workspace ledger capacity exceeded:"));

        let override_data = TempDir::new().unwrap();
        let mut override_store = WorkspaceStore::open(override_data.path(), 0).unwrap();
        assert!(!persist_plan_blobs(&mut override_store, &plans, 1, true).unwrap());
    }

    #[test]
    fn undo_refuses_an_irreversible_patch_with_its_reason() {
        use crate::IrreversibleReason as Reason;
        let data = TempDir::new().unwrap();
        let workspace = TempDir::new().unwrap();
        let scratch = TempDir::new().unwrap();
        let mut store = WorkspaceStore::open(data.path(), 0).unwrap();
        let applied = |reason: Option<Reason>| PatchSet {
            patch_id: "patch".into(),
            task_id: "task".into(),
            run_id: "run".into(),
            state: PatchState::Applied,
            base_revision: 0,
            applied_revision: Some(1),
            files: Vec::new(),
            applied_files: Vec::new(),
            applied_selection: Vec::new(),
            applied_selection_known: true,
            conflict_operation: None,
            conflict_selection: Vec::new(),
            reversible: false,
            irreversible_reason: reason,
            created_at: 1,
        };
        for (reason, expected) in [
            (None, "inverse data was not retained"),
            (Some(Reason::Capacity), "inverse data was not retained"),
            (Some(Reason::StopUnproven), "not confirmed stopped"),
            (Some(Reason::Overlap), "another run shared its directory"),
            (Some(Reason::PathUnsupported), "no lossless key"),
            (Some(Reason::FidelityUnknown), "original bytes are unknown"),
        ] {
            let mut patch = applied(reason);
            let error = undo_with_options(
                workspace.path(),
                scratch.path(),
                &mut store,
                &mut patch,
                &[],
                UndoOptions {
                    revision: 2,
                    now: 2,
                    atomic_preflight: false,
                },
            )
            .unwrap_err();
            assert!(error.contains(expected), "{reason:?}: {error}");
            assert_eq!(patch.state, PatchState::Applied);
        }
    }
}
