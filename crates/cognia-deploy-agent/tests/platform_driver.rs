//! The platform drivers against scripted `docker` and `kubectl` binaries.
#![cfg(unix)]

use cognia_deploy_agent::{
    ActiveRelease, ComposeConfig, ComposeDriver, Driver, DriverError,
    ExternalSnapshotAdapterConfig, KubernetesConfig, KubernetesDriver,
};
use cognia_deployment::agent_protocol::{AgentRelease, CollectedLogs, RestoreSource};
use cognia_deployment::DeploymentTarget;
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

const IMAGE: &str =
    "registry/server@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// A platform CLI: logs its arguments to `<name>.log`, then runs the first
/// matching `case` arm. `$dir` is the test's directory.
fn cli(dir: &Path, name: &str, arms: &str) -> PathBuf {
    let path = dir.join(name);
    fs::write(
        &path,
        format!(
            "#!/bin/sh\ndir=$(dirname \"$0\")\necho \"$*\" >> \"$0.log\"\ncase \"$*\" in\n{arms}\n*) echo ok ;;\nesac\n"
        ),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn commands(dir: &Path, name: &str) -> String {
    fs::read_to_string(dir.join(format!("{name}.log"))).unwrap_or_default()
}

/// A server that is always ready.
async fn ready_server() -> Url {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut request = [0_u8; 4096];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 14\r\nconnection: close\r\n\r\n{\"ready\":true}",
                    )
                    .await;
            });
        }
    });
    Url::parse(&url).unwrap()
}

/// Nothing answers there.
fn dead_server() -> Url {
    Url::parse("http://127.0.0.1:1").unwrap()
}

fn target(topology: &str, root: &Path, public_url: &Url, runtime_class: Option<&str>) -> DeploymentTarget {
    let compose = topology == "compose";
    let mut spec = json!({
        "topology": topology,
        "publicUrl": public_url,
        "controller": { "url": "https://ops.example.com", "credentialRef": "ops/staging" },
        "identity": {
            "provider": "oidc", "issuer": "https://auth.example.com/oidc",
            "audience": "https://server.example.com/api", "tenantClaim": "organization_id",
            "scopes": { "read": "servers:read", "operate": "servers:operate", "admin": "servers:admin" }
        },
        "objectStore": {
            "provider": "s3-compatible", "endpoint": "https://s3.example.com",
            "region": "auto", "bucket": "backups", "pathStyle": false,
            "credentialRef": "backups/staging"
        },
        "snapshots": if compose {
            json!({ "provider": "external-command", "adapterRef": "zfs" })
        } else {
            json!({ "provider": "kubernetes-csi", "className": "snapshots" })
        },
        "tls": if compose {
            json!({ "provider": "acme-http01" })
        } else {
            json!({ "provider": "ingress", "secretRef": "cognia-tls" })
        },
        "secrets": {
            "provider": if compose { "file" } else { "kubernetes" },
            "rootRef": "cognia/staging"
        },
        "images": {
            "server": IMAGE,
            "runner": IMAGE.replace("server", "runner"),
            "workspaceRuntime": IMAGE.replace("server", "runtime")
        }
    });
    if compose {
        spec["compose"] = json!({ "projectName": "cognia", "deploymentRoot": root });
    } else {
        spec["kubernetes"] = json!({
            "namespace": "cognia",
            "ingressClassName": "nginx",
            "storageClassName": "encrypted",
            "runtimeClassName": runtime_class
        });
    }
    serde_json::from_value(json!({
        "apiVersion": "deploy.cognia.dev/v1alpha1",
        "kind": "DeploymentTarget",
        "metadata": { "id": "staging", "label": "Staging" },
        "spec": spec
    }))
    .unwrap()
}

fn release() -> AgentRelease {
    AgentRelease {
        server_image: IMAGE.into(),
        runner_image: IMAGE.replace("server", "runner"),
        workspace_runtime_image: IMAGE.replace("server", "runtime"),
        agent_bundle_image: None,
        retained_agent_bundle_images: Vec::new(),
        config_revision: "7".into(),
    }
}

fn compose(dir: &Path, docker: PathBuf, adapter: Option<PathBuf>, url: &Url) -> ComposeDriver {
    ComposeDriver::new(ComposeConfig {
        deployment_root: dir.into(),
        runtime_override_file: dir.join("override.json"),
        snapshot_adapter: adapter.map(|binary| ExternalSnapshotAdapterConfig {
            binary,
            adapter_ref: "zfs".into(),
        }),
        public_url: url.clone(),
        docker_binary: docker,
        project_name: "cognia".into(),
    })
    .unwrap()
}

fn kubernetes(kubectl: PathBuf, url: &Url) -> KubernetesDriver {
    KubernetesDriver::new(KubernetesConfig {
        kubectl_binary: kubectl,
        namespace: "cognia".into(),
        public_url: url.clone(),
        maintenance_image: format!("registry/maintenance@sha256:{}", "b".repeat(64)),
        data_pvc_name: "data-cognia-server-0".into(),
        snapshot_class_name: "snapshots".into(),
        restore_storage_class_name: "encrypted".into(),
        restore_storage_size: "10Gi".into(),
    })
    .unwrap()
}

const OBJECT_BACKUP: &str = r#"{"recoveryPoints":[{"id":"backup-1","kind":"object-store"}]}"#;

#[tokio::test]
async fn compose_backups_and_restores_go_through_the_snapshot_adapter() {
    let dir = tempfile::tempdir().unwrap();
    let url = ready_server().await;
    let docker = cli(
        dir.path(),
        "docker",
        &format!("*operator/maintenance/backups*) echo '{OBJECT_BACKUP}' ;;"),
    );
    let adapter = dir.path().join("adapter");
    fs::write(
        &adapter,
        format!(
            r#"#!/bin/sh
cat > "$0.request"
case "$(cat "$0.request")" in
*'"action":"create"'*) echo '{{"recoveryPoint":{{"id":"snapshot-backup-1","kind":"snapshot","manifestSha256":"{}","sizeBytes":1,"verified":true,"createdAt":"2026-08-01T10:00:00Z"}}}}' ;;
*) echo '{{"volumeName":"cognia-restore-restored","verified":true,"verification":{{"files":3}}}}' ;;
esac
"#,
            "a".repeat(64)
        ),
    )
    .unwrap();
    fs::set_permissions(&adapter, fs::Permissions::from_mode(0o755)).unwrap();
    let driver = compose(dir.path(), docker, Some(adapter), &url);

    let backup = driver.backup("backup-1").await.unwrap();
    let ids = backup["recoveryPoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|point| point["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["backup-1", "snapshot-backup-1"]);

    // No server container yet: `ps --quiet` prints nothing.
    fs::write(dir.path().join("docker"), "#!/bin/sh\nexit 0\n").unwrap();
    let restored = driver
        .restore("snapshot-backup-1", "restored", RestoreSource::Local, None)
        .await
        .unwrap();
    assert_eq!(restored["verification"]["files"], 3);
    assert_eq!(restored["trafficSwitched"], true);
    let request: Value =
        serde_json::from_slice(&fs::read(dir.path().join("adapter.request")).unwrap()).unwrap();
    assert_eq!(request["destinationVolumeName"], "cognia-restore-restored");
}

#[tokio::test]
async fn an_object_backup_survives_a_volume_snapshot_that_fails() {
    let dir = tempfile::tempdir().unwrap();
    let url = dead_server();
    let backups = format!("*operator/maintenance/backups*) echo '{OBJECT_BACKUP}' ;;");
    let adapter = cli(dir.path(), "adapter", "*) echo 'pool is full' >&2; exit 1 ;;");
    let compose = compose(
        dir.path(),
        cli(dir.path(), "docker", &backups),
        Some(adapter),
        &url,
    );
    let kubectl = cli(
        dir.path(),
        "kubectl",
        &format!(
            "{backups}\n*'get statefulset'*) cat \"$dir/statefulset.json\" ;;\n*'get volumesnapshot '*) ;;\n*readyToUse*) echo 'pool is full' >&2; exit 1 ;;"
        ),
    );
    fs::write(
        dir.path().join("statefulset.json"),
        statefulset(None).to_string(),
    )
    .unwrap();
    let kubernetes = kubernetes(kubectl, &url);
    for driver in [&compose as &dyn Driver, &kubernetes] {
        let Err(DriverError::Incomplete { completed, reason }) = driver.backup("backup-1").await
        else {
            panic!("the finished object backup was lost");
        };
        assert_eq!(completed["recoveryPoints"][0]["id"], "backup-1");
        assert!(reason.contains("pool is full"), "{reason}");
    }
}

/// The server StatefulSet on its own claim, or on the restored PVC.
fn statefulset(restored: Option<&str>) -> Value {
    let mut pod = json!({
        "containers": [{
            "image": IMAGE,
            "volumeMounts": [
                { "name": "tmp", "mountPath": "/tmp" },
                { "name": "data", "mountPath": "/data" }
            ]
        }],
        "volumes": [{ "name": "tmp", "emptyDir": {} }]
    });
    if let Some(pvc) = restored {
        let name = format!("data-{pvc}");
        pod["containers"][0]["volumeMounts"][1]["name"] = json!(name);
        pod["volumes"].as_array_mut().unwrap().push(json!({
            "name": name,
            "persistentVolumeClaim": { "claimName": pvc }
        }));
    }
    json!({
        "spec": {
            "template": { "spec": pod },
            "volumeClaimTemplates": [{ "metadata": { "name": "data" } }]
        }
    })
}

/// A cluster where the restored volume never becomes ready. `arms` come first
/// and break the way back.
async fn kubernetes_restore(url: &Url, arms: &str) -> (Result<Value, DriverError>, String) {
    let dir = tempfile::tempdir().unwrap();
    for (name, value) in [
        ("original.json", statefulset(None)),
        ("switched.json", statefulset(Some("restored"))),
    ] {
        fs::write(dir.path().join(name), value.to_string()).unwrap();
    }
    fs::copy(
        dir.path().join("original.json"),
        dir.path().join("live.json"),
    )
    .unwrap();
    let kubectl = cli(
        dir.path(),
        "kubectl",
        &format!(
            r#"{arms}
*'get statefulset'*) cat "$dir/live.json" ;;
*'get pvc'*|*'get pods'*) ;;
*'logs job/'*) echo '{{"verified":true}}' ;;
*'patch statefulset'*'volumes/-'*) cp "$dir/switched.json" "$dir/live.json" ;;
*'patch statefulset'*) cp "$dir/original.json" "$dir/live.json" ;;
*'rollout status'*) ! grep -q restored "$dir/live.json" || [ -f "$dir/restored-works" ] ;;"#
        ),
    );
    if arms.contains("restored-works") {
        fs::write(dir.path().join("restored-works"), "").unwrap();
    }
    let result = kubernetes(kubectl, url)
        .restore("backup-1", "restored", RestoreSource::Local, None)
        .await;
    (result, commands(dir.path(), "kubectl"))
}

#[tokio::test]
async fn a_kubernetes_restore_switches_the_data_volume_while_no_pod_runs() {
    let (result, commands) = kubernetes_restore(&ready_server().await, "restored-works) ;;").await;
    assert_eq!(result.unwrap()["trafficSwitched"], true);
    let order = [
        "--replicas=0",
        "get pods",
        "patch statefulset",
        "--replicas=1",
        "rollout status",
    ]
    .map(|step| commands.find(step).unwrap_or_else(|| panic!("no {step}: {commands}")));
    assert!(order.is_sorted(), "{commands}");
}

#[tokio::test]
async fn a_kubernetes_restore_is_rolled_back_only_when_the_old_volume_is_ready_again() {
    let url = ready_server().await;
    let (result, commands) = kubernetes_restore(&url, "").await;
    assert!(
        matches!(result, Err(DriverError::Reverted(_))),
        "{result:?}"
    );
    // The volume the switch added goes with it: a pod would wait for its PVC.
    assert!(
        commands.contains(r#"{"op":"remove","path":"/spec/template/spec/volumes/1"}"#),
        "{commands}"
    );

    for (broken, arms) in [
        (
            "the patch back",
            r#"*'patch statefulset'*'"value":"data"'*) exit 1 ;;"#,
        ),
        (
            "the rollout back",
            "*'rollout status'*) exit 1 ;;",
        ),
        (
            "the old pod still there",
            "*'get pods'*) grep -q restored \"$dir/live.json\" && echo pod/cognia-server-0 ;;",
        ),
        (
            "a patch that is accepted and does nothing",
            r#"*'patch statefulset'*'"value":"data"'*) ;;
*'rollout status'*) n=$(cat "$dir/n" 2>/dev/null); echo "x$n" > "$dir/n"; [ -n "$n" ] ;;"#,
        ),
    ] {
        let (result, _) = kubernetes_restore(&url, arms).await;
        assert!(
            matches!(result, Err(DriverError::RevertFailed(_))),
            "{broken}: {result:?}"
        );
    }
    // Everything rolled out, and the server does not answer.
    let (result, _) = kubernetes_restore(&dead_server(), "").await;
    assert!(
        matches!(result, Err(DriverError::RevertFailed(_))),
        "{result:?}"
    );
}

/// A project whose server never becomes ready on the restored volume.
async fn compose_restore(url: &Url, arms: &str) -> (Result<Value, DriverError>, Value) {
    let dir = tempfile::tempdir().unwrap();
    let docker = cli(
        dir.path(),
        "docker",
        &format!(
            r#"{arms}
*'ps --all --quiet'*) echo container-1 ;;
inspect*) if grep -q restored "$dir/override.json"; then v=cognia-restore-restored; else v=cognia-data; fi
  echo '[{{"Config":{{"Image":"{IMAGE}"}},"Mounts":[{{"Destination":"/data","Name":"'$v'"}}]}}]' ;;
*' run --rm '*) echo '{{"verified":true}}' ;;
*' up -d '*) ! grep -q restored "$dir/override.json" ;;"#
        ),
    );
    let driver = compose(dir.path(), docker, None, url);
    let mut target = target("compose", dir.path(), url, None);
    target.spec.snapshots = serde_json::from_value(json!({ "provider": "none" })).unwrap();
    let release = release();
    let result = driver
        .restore(
            "backup-1",
            "restored",
            RestoreSource::Local,
            Some(ActiveRelease {
                release: &release,
                target: &target,
            }),
        )
        .await;
    let configured =
        serde_json::from_slice(&fs::read(dir.path().join("override.json")).unwrap()).unwrap();
    (result, configured)
}

#[tokio::test]
async fn a_compose_restore_is_rolled_back_only_when_the_old_volume_is_ready_again() {
    let url = ready_server().await;
    let (result, configured) = compose_restore(&url, "").await;
    assert!(
        matches!(result, Err(DriverError::Reverted(_))),
        "{result:?}"
    );
    assert_eq!(configured, json!({ "services": {} }));

    for (broken, url, arms) in [
        ("the start", &url, "*' up -d '*) exit 1 ;;".to_owned()),
        ("the readiness", &dead_server(), String::new()),
        (
            "another volume",
            &url,
            format!(
                r#"inspect*) n=$(cat "$dir/n" 2>/dev/null); echo "x$n" > "$dir/n"
  echo '[{{"Config":{{"Image":"{IMAGE}"}},"Mounts":[{{"Destination":"/data","Name":"cognia-'$n'"}}]}}]' ;;"#
            ),
        ),
        (
            "another image",
            &url,
            r#"inspect*) echo '[{"Config":{"Image":"registry/server:latest"},"Mounts":[{"Destination":"/data","Name":"cognia-data"}]}]' ;;"#
                .to_owned(),
        ),
    ] {
        let (result, _) = compose_restore(url, &arms).await;
        assert!(
            matches!(result, Err(DriverError::RevertFailed(_))),
            "{broken}: {result:?}"
        );
    }
}

const ARCHIVE_RESTORE: &str =
    "restore --recovery-point backup-1 --destination-volume /restore --read-only-smoke";

/// The one command that restores an archive under Compose, and the object
/// store it was given.
async fn compose_archive_restore(source: RestoreSource) -> (String, String) {
    let dir = tempfile::tempdir().unwrap();
    let url = ready_server().await;
    let docker = cli(
        dir.path(),
        "docker",
        r#"*'ps --all --quiet'*) ;;
*' run --rm '*) echo "$COGNIA_S3_ENDPOINT $COGNIA_S3_BUCKET" > "$dir/store"; echo '{"verified":true}' ;;"#,
    );
    let mut target = target("compose", dir.path(), &url, None);
    target.spec.snapshots = serde_json::from_value(json!({ "provider": "none" })).unwrap();
    let release = release();
    let active = ActiveRelease {
        release: &release,
        target: &target,
    };
    let restored = compose(dir.path(), docker, None, &url)
        .restore("backup-1", "restored", source, Some(active))
        .await
        .unwrap();
    assert_eq!(restored["trafficSwitched"], true);
    let commands = commands(dir.path(), "docker");
    let run = commands
        .lines()
        .filter(|line| line.contains(" run --rm "))
        .collect::<Vec<_>>();
    assert_eq!(run.len(), 1, "{commands}");
    let store = fs::read_to_string(dir.path().join("store")).unwrap();
    (run[0].to_owned(), store)
}

/// What a Kubernetes restore creates: the PVC, then the Job's only container.
async fn kubernetes_restore_resources(
    recovery_point_id: &str,
    source: RestoreSource,
) -> (Value, Value) {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("live.json"), statefulset(None).to_string()).unwrap();
    let kubectl = cli(
        dir.path(),
        "kubectl",
        r#"*'create -f -'*) cat >> "$dir/created.json"; echo >> "$dir/created.json" ;;
*'get statefulset'*) cat "$dir/live.json" ;;
*'get pvc'*|*'get pods'*) ;;
*'logs job/'*) echo '{"verified":true}' ;;"#,
    );
    let restored = kubernetes(kubectl, &ready_server().await)
        .restore(recovery_point_id, "restored", source, None)
        .await
        .unwrap();
    assert_eq!(restored["trafficSwitched"], true);
    let created = fs::read_to_string(dir.path().join("created.json")).unwrap();
    let created = created
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(created.len(), 2, "{created:?}");
    let pod = &created[1]["spec"]["template"]["spec"];
    for (volume, secret) in [
        ("backup-secrets", "cognia-backup-secrets"),
        ("backup-keys", "cognia-backup-keys"),
    ] {
        let volumes = pod["volumes"].as_array().unwrap();
        assert!(
            volumes
                .iter()
                .any(|entry| entry["name"] == volume && entry["secret"]["secretName"] == secret),
            "{volumes:?}"
        );
    }
    (created[0].clone(), pod["containers"][0].clone())
}

/// The default restore is the command every server image knows, so only a
/// choice of the object store depends on the image's version.
#[tokio::test]
async fn a_restore_reads_the_object_store_copy_only_when_it_was_chosen() {
    for (source, arguments) in [
        (RestoreSource::Local, ARCHIVE_RESTORE.to_owned()),
        (
            RestoreSource::ObjectStore,
            format!("{ARCHIVE_RESTORE} --from-object-store"),
        ),
    ] {
        let (run, store) = compose_archive_restore(source).await;
        assert!(
            run.ends_with(&format!(" cognia-server {arguments}")),
            "{run}"
        );
        assert_eq!(store.trim(), "https://s3.example.com/ backups");

        let (pvc, container) = kubernetes_restore_resources("backup-1", source).await;
        assert!(pvc["spec"]["dataSource"].is_null(), "{pvc}");
        assert_eq!(
            container["command"],
            json!(format!("cognia-server {arguments}")
                .split(' ')
                .collect::<Vec<_>>())
        );
        let environment = container["env"].as_array().unwrap();
        for (name, key) in [
            ("COGNIA_S3_ENDPOINT", "objectStoreEndpoint"),
            ("COGNIA_S3_REGION", "objectStoreRegion"),
            ("COGNIA_S3_BUCKET", "objectStoreBucket"),
            ("COGNIA_S3_PATH_STYLE", "objectStorePathStyle"),
            ("COGNIA_BACKUP_PREFIX", "backupPrefix"),
        ] {
            assert!(
                environment.iter().any(|entry| entry["name"] == name
                    && entry["valueFrom"]["configMapKeyRef"]["key"] == key),
                "{name}: {environment:?}"
            );
        }
        for (name, file) in [
            ("COGNIA_S3_ACCESS_KEY_FILE", "s3-access-key"),
            ("COGNIA_S3_SECRET_KEY_FILE", "s3-secret-key"),
        ] {
            assert!(
                environment.iter().any(|entry| entry["name"] == name
                    && entry["value"] == format!("/run/cognia-backup-secrets/{file}")),
                "{name}: {environment:?}"
            );
        }
    }
}

/// A volume snapshot is restored by the platform. A restore that asks for the
/// object store is never answered with the snapshot instead.
#[tokio::test]
async fn a_volume_snapshot_does_not_stand_in_for_an_object_store_copy() {
    let (pvc, container) =
        kubernetes_restore_resources("snapshot-backup-1", RestoreSource::Local).await;
    assert_eq!(pvc["spec"]["dataSource"]["name"], "snapshot-backup-1");
    assert_eq!(container["command"][1], "verify-restore");

    let (pvc, container) =
        kubernetes_restore_resources("snapshot-backup-1", RestoreSource::ObjectStore).await;
    assert!(pvc["spec"]["dataSource"].is_null(), "{pvc}");
    let command = container["command"].as_array().unwrap();
    assert_eq!(command[1], "restore");
    assert_eq!(command.last().unwrap(), "--from-object-store");
}

/// A preflight of the registered target: its own values reach the platform
/// check, and a target this agent could not deploy does not pass.
#[tokio::test]
async fn a_preflight_checks_the_target_it_was_given() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let url = dead_server();
    let docker = cli(
        &root,
        "docker",
        "*'config --quiet'*) [ \"$COGNIA_S3_BUCKET\" = backups ] && [ \"$COGNIA_CONFIG_REVISION\" = 7 ] ;;",
    );
    let adapter = cli(&root, "adapter", "");
    let compose = compose(&root, docker, Some(adapter), &url);
    let kubectl = cli(&root, "kubectl", "");
    let kubernetes = kubernetes(kubectl, &url);
    for (driver, topology) in [
        (&compose as &dyn Driver, "compose"),
        (&kubernetes, "kubernetes"),
    ] {
        let target = target(topology, &root, &url, None);
        let checked = driver.preflight(7, &target).await.unwrap();
        assert_eq!(checked["targetRevision"], 7);
        let digest = checked["targetSha256"].as_str().unwrap();
        assert_eq!(digest.len(), 64);

        let mut changed = target.clone();
        changed.spec.object_store.region = "other".into();
        let changed_digest = driver.preflight(7, &changed).await.unwrap();
        assert_ne!(changed_digest["targetSha256"], digest);

        let log = commands(&root, "docker") + &commands(&root, "kubectl");
        let mut elsewhere = target.clone();
        elsewhere.spec.public_url = Url::parse("https://elsewhere.example.com").unwrap();
        let mut vault = target;
        vault.spec.secrets =
            serde_json::from_value(json!({ "provider": "vault", "rootRef": "r" })).unwrap();
        for target in [elsewhere, vault] {
            assert!(matches!(
                driver.preflight(7, &target).await,
                Err(DriverError::Configuration(_))
            ));
        }
        assert_eq!(
            commands(&root, "docker") + &commands(&root, "kubectl"),
            log,
            "a refused target ran a command"
        );
    }
}

/// The second collection carries the first one's cursor and returns only what
/// the log gained, even when several lines share a timestamp.
#[tokio::test]
async fn a_second_log_collection_returns_only_new_lines() {
    let dir = tempfile::tempdir().unwrap();
    let url = dead_server();
    let log = dir.path().join("server.log");
    let arm = "*logs*) cat \"$dir/server.log\" ;;";
    let compose = compose(dir.path(), cli(dir.path(), "docker", arm), None, &url);
    let kubernetes = kubernetes(cli(dir.path(), "kubectl", arm), &url);
    for driver in [&compose as &dyn Driver, &kubernetes] {
        let collect = |after, limit| async move {
            let result = driver.collect_logs(Option::as_ref(&after), limit).await.unwrap();
            serde_json::from_value::<CollectedLogs>(result).unwrap()
        };
        let first_lines = "2026-08-01T10:00:00.000000001Z started\n\
                           2026-08-01T10:00:00.000000002Z listening\n\
                           2026-08-01T10:00:00.000000002Z listening\n";
        fs::write(&log, first_lines).unwrap();
        let first = collect(None, 100).await;
        assert_eq!(first.lines.len(), 3);
        assert_eq!(first.lines[0].message, "started");

        let nothing = collect(first.cursor.clone(), 100).await;
        assert!(nothing.lines.is_empty(), "{nothing:?}");
        assert_eq!(nothing.cursor, first.cursor);

        fs::write(
            &log,
            format!("{first_lines}2026-08-01T10:00:00.000000002Z listening\n2026-08-01T10:00:01Z ready\n"),
        )
        .unwrap();
        let second = collect(first.cursor, 100).await;
        let messages = second.lines.iter().map(|line| line.message.as_str());
        assert_eq!(messages.collect::<Vec<_>>(), ["listening", "ready"]);
        assert!(!second.truncated);

        let bounded = collect(nothing.cursor, 1).await;
        assert_eq!(bounded.lines[0].message, "ready");
        assert!(bounded.truncated, "a left out line was not reported");
    }
    assert!(commands(dir.path(), "docker")
        .contains("--timestamps --tail 101 --since 2026-08-01T10:00:00.000000002Z"));
    assert!(commands(dir.path(), "kubectl")
        .contains("--tail 101 --since-time 2026-08-01T10:00:00.000000002Z"));
}

/// A backup that is delivered again after an interrupted attempt took its
/// snapshot uses that snapshot. One of that name from elsewhere is not its own.
#[tokio::test]
async fn a_backup_delivered_again_uses_the_snapshot_it_took() {
    let run = |source: Option<&'static str>| async move {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("statefulset.json"),
            statefulset(None).to_string(),
        )
        .unwrap();
        let taken = |source: &str| {
            json!({
                "metadata": { "uid": "uid-1" },
                "spec": { "source": { "persistentVolumeClaimName": source } },
                "status": {
                    "boundVolumeSnapshotContentName": "content-1",
                    "creationTime": "2026-08-01T10:00:00Z",
                    "restoreSize": "10Gi"
                }
            })
            .to_string()
        };
        fs::write(dir.path().join("new.json"), taken("data-cognia-server-0")).unwrap();
        if let Some(source) = source {
            fs::write(dir.path().join("snapshot.json"), taken(source)).unwrap();
        }
        let kubectl = cli(
            dir.path(),
            "kubectl",
            &format!(
                r#"*operator/maintenance/backups*) echo '{OBJECT_BACKUP}' ;;
*'get statefulset'*) cat "$dir/statefulset.json" ;;
*'create -f -'*)
  [ ! -f "$dir/snapshot.json" ] || {{ echo 'AlreadyExists' >&2; exit 1; }}
  cp "$dir/new.json" "$dir/snapshot.json" ;;
*'get volumesnapshot'*) [ ! -f "$dir/snapshot.json" ] || cat "$dir/snapshot.json" ;;"#
            ),
        );
        let result = kubernetes(kubectl, &dead_server()).backup("backup-1").await;
        (result, commands(dir.path(), "kubectl"))
    };

    for source in [None, Some("data-cognia-server-0")] {
        let (result, commands) = run(source).await;
        let points = result.unwrap()["recoveryPoints"].clone();
        assert_eq!(points[1]["id"], "snapshot-backup-1", "{source:?}");
        assert_eq!(commands.contains("create -f -"), source.is_none());
        assert!(commands.contains("readyToUse"), "{source:?}: {commands}");
    }
    let (result, _) = run(Some("somebody-elses-pvc")).await;
    let Err(DriverError::Incomplete { reason, .. }) = result else {
        panic!("{result:?}");
    };
    assert!(reason.contains("somebody-elses-pvc"), "{reason}");
}

const WANTED: &str = "cognia-server-good";
const OTHER: &str = "cognia-server-bad";

fn pod(revision: &str, ready: bool) -> Value {
    json!({
        "metadata": {
            "uid": "uid-1",
            "labels": { "app": "cognia-server", "controller-revision-hash": revision }
        },
        "status": {
            "conditions": [{ "type": "Ready", "status": if ready { "True" } else { "False" } }]
        }
    })
}

/// Activate a release on a cluster that behaves as a StatefulSet with
/// `OrderedReady` does: it replaces a ready pod itself and waits for one that
/// is not ready. Its status describes the earlier template for one more read
/// after the change. `delete` is what a deletion does.
async fn activate_over(
    pod: Option<Value>,
    delete: &str,
) -> (Result<(), DriverError>, String, Option<Value>) {
    let dir = tempfile::tempdir().unwrap();
    let url = dead_server();
    for (name, observed, revision) in [("stale.json", 1, OTHER), ("fresh.json", 2, WANTED)] {
        let mut live = statefulset(None);
        live["metadata"]["generation"] = json!(2);
        live["status"] = json!({ "observedGeneration": observed, "updateRevision": revision });
        fs::write(dir.path().join(name), live.to_string()).unwrap();
    }
    if let Some(pod) = pod {
        fs::write(dir.path().join("pod.json"), pod.to_string()).unwrap();
    }
    let kubectl = cli(
        dir.path(),
        "kubectl",
        &format!(
            r#"*'set env'*) cp "$dir/stale.json" "$dir/live.json" ;;
*'get statefulset'*)
  [ -f "$dir/live.json" ] && cat "$dir/live.json" || cat "$dir/fresh.json"
  cp "$dir/fresh.json" "$dir/live.json" ;;
*'get pod '*) [ ! -f "$dir/pod.json" ] || cat "$dir/pod.json" ;;
*'delete --raw'*) cat > "$dir/delete.json"; {delete} ;;
*'rollout status'*)
  [ ! -f "$dir/pod.json" ] || grep -q '"True"\|{WANTED}\|deletionTimestamp' "$dir/pod.json" ||
    {{ echo 'timed out waiting for the condition' >&2; exit 1; }} ;;"#
        ),
    );
    let target = target("kubernetes", dir.path(), &url, None);
    let result = kubernetes(kubectl, &url)
        .activate_release(&release(), &target)
        .await;
    let options = fs::read(dir.path().join("delete.json"))
        .ok()
        .map(|bytes| serde_json::from_slice(&bytes).unwrap());
    (result, commands(dir.path(), "kubectl"), options)
}

/// A release whose pod never becomes ready blocks the StatefulSet, also after
/// its template was put back. Its pod has to go for the rollback to go on.
#[tokio::test]
async fn a_rollback_deletes_the_pod_that_blocks_it() {
    let gone = r#"rm "$dir/pod.json""#;
    let (result, commands, options) = activate_over(Some(pod(OTHER, false)), gone).await;
    result.unwrap();
    assert_eq!(options.unwrap()["preconditions"]["uid"], "uid-1");
    let order = [
        "set env statefulset/cognia-server",
        "delete --raw /api/v1/namespaces/cognia/pods/cognia-server-0 -f -",
        "rollout status",
    ]
    .map(|step| commands.find(step).unwrap_or_else(|| panic!("no {step}: {commands}")));
    assert!(order.is_sorted(), "{commands}");

    let mut leaving = pod(OTHER, false);
    leaving["metadata"]["deletionTimestamp"] = json!("2026-08-01T10:00:00Z");
    for (left_alone, pod) in [
        ("a ready pod", Some(pod(OTHER, true))),
        ("a pod of the wanted revision", Some(pod(WANTED, false))),
        ("a pod that goes away already", Some(leaving)),
        ("no pod", None),
    ] {
        let (result, commands, _) = activate_over(pod, gone).await;
        result.unwrap();
        assert!(!commands.contains("delete"), "{left_alone}: {commands}");
    }

    let (result, commands, _) =
        activate_over(Some(pod(OTHER, false)), "echo Forbidden >&2; exit 1").await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Forbidden"), "{error}");
    assert!(!commands.contains("rollout status"), "{commands}");

    // The controller replaced it between the two calls.
    let mut successor = pod(WANTED, false);
    successor["metadata"]["uid"] = json!("uid-2");
    let replaced = format!("echo '{successor}' > \"$dir/pod.json\"; echo Conflict >&2; exit 1");
    let (result, _, _) = activate_over(Some(pod(OTHER, false)), &replaced).await;
    result.unwrap();
}

/// Release A names a runtime class and B none: B runs on the one the pod
/// template had before A, not on A's.
#[tokio::test]
async fn a_release_without_a_runtime_class_gives_back_the_one_it_found() {
    for base in [None, Some("kata")] {
        let dir = tempfile::tempdir().unwrap();
        let url = dead_server();
        let kubectl = cli(
            dir.path(),
            "kubectl",
            "*'get statefulset'*) cat \"$dir/live.json\" ;;",
        );
        let driver = kubernetes(kubectl, &url);
        let live = |class: Option<&str>, annotation: Option<&str>| {
            let mut live = statefulset(None);
            live["spec"]["template"]["spec"]["runtimeClassName"] = json!(class);
            live["metadata"]["annotations"]["dev.cognia.runtime-class-base"] = json!(annotation);
            fs::write(dir.path().join("live.json"), live.to_string()).unwrap();
        };
        let deploy = |class: Option<&'static str>| {
            let (driver, root, url) = (&driver, dir.path(), &url);
            async move {
                let target = target("kubernetes", root, url, class);
                driver.activate_release(&release(), &target).await.unwrap();
                let all = commands(root, "kubectl");
                fs::write(root.join("kubectl.log"), "").unwrap();
                all.lines()
                    .filter(|line| line.contains("patch statefulset"))
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            }
        };
        live(base, None);
        let set = deploy(Some("gvisor")).await;
        assert!(set[0].contains(r#""runtimeClassName":"gvisor""#), "{set:?}");
        let kept = base.unwrap_or("");
        assert!(
            set[0].contains(&format!(r#""dev.cognia.runtime-class-base":"{kept}""#)),
            "{set:?}"
        );

        live(Some("gvisor"), Some(kept));
        let back = deploy(None).await;
        let expected = base.map_or("null".to_owned(), |base| format!("\"{base}\""));
        assert!(
            back[0].contains(&format!(r#""runtimeClassName":{expected}"#)),
            "{back:?}"
        );

        // A class no release set is the overlay's, and stays.
        live(base, None);
        assert!(deploy(None).await.is_empty());
    }
}
