// Include this file inside team_files_api.rs's existing tests module in a scratch checkout.
// Each assertion records current behavior at ada34cfab67f.

#[tokio::test]
async fn round2_reserve_replay_after_complete() {
    let f = Fixture::new();
    let member = f.grant(MEMBER);
    let base = json!({"mustNotExist": true});
    let (status, first) = f
        .reserve(&member, "report.txt", b"first", base.clone(), "stable-key")
        .await;
    assert_eq!(status, StatusCode::CREATED);
    f.send_parts(&member, &first, b"first").await;
    let id = first["upload"]["id"].as_str().unwrap();
    let complete = format!("/uploads/{id}/complete");
    let (status, committed) = f.call("POST", &complete, &member, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (replay_status, replay) = f
        .reserve(&member, "report.txt", b"first", base, "stable-key")
        .await;
    assert_eq!(
        (replay_status, replay["reason"].as_str()),
        (StatusCode::CONFLICT, Some("exists"))
    );
    let (status, again) = f.call("POST", &complete, &member, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["version"]["id"], committed["version"]["id"]);
    println!("replaying reserve returned 409 exists; repeating complete returned the same version");
}

#[tokio::test]
async fn round2_stale_trash_item_purge_deletes_restored_file() {
    let f = Fixture::new();
    let member = f.grant(MEMBER);
    let maintainer = f.grant(OWNER);
    let one = f.put("report.txt", b"alpha").await;
    let id = one["entry"]["id"].as_str().unwrap();
    let entry = format!("/entries/{id}");
    let (status, trashed) = f
        .call(
            "POST",
            &format!("{entry}/trash"),
            &member,
            json!({"baseRevision": one["entry"]["revision"]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(trashed["trashedAt"].is_number());
    let (status, restored) = f
        .call("POST", &format!("{entry}/restore"), &member, Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(restored["trashedAt"].is_null());
    assert_eq!(
        f.call("DELETE", &entry, &maintainer, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        f.call("GET", &entry, &member, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    println!("permanent deletion of an earlier trash selection removed the live restored entry");
}

#[tokio::test]
async fn round2_directory_cursor_across_renames() {
    let f = Fixture::new();
    let member = f.grant(MEMBER);
    let first = f.put("b.txt", b"first").await;
    f.put("d.txt", b"second").await;
    let third = f.put("f.txt", b"third").await;
    f.put("h.txt", b"fourth").await;
    let (_, before) = f.call("GET", "?limit=2", &member, Value::Null).await;
    assert_eq!(paths(&before), vec!["file:b.txt", "file:d.txt"]);
    let cursor = before["nextCursor"].as_str().unwrap();
    for (entry, target) in [(&first["entry"], "z.txt"), (&third["entry"], "a.txt")] {
        let id = entry["id"].as_str().unwrap();
        let (status, _) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": target, "baseRevision": entry["revision"]}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (_, after) = f
        .call(
            "GET",
            &format!("?limit=2&cursor={cursor}"),
            &member,
            Value::Null,
        )
        .await;
    assert_eq!(paths(&after), vec!["file:h.txt", "file:z.txt"]);
    assert_eq!(before["items"][0]["id"], after["items"][1]["id"]);
    assert!(!after["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"] == third["entry"]["id"]));
    println!("two pages observed one id twice and missed a moved id");
}

#[tokio::test]
async fn round2_folder_confirmation_then_concurrent_upload() {
    let f = Fixture::new();
    let member = f.grant(MEMBER);
    f.put("docs/known.txt", b"a").await;
    let (_, before) = f.call("GET", "?prefix=docs", &member, Value::Null).await;
    assert_eq!(paths(&before), vec!["file:docs/known.txt"]);
    f.put("docs/added.txt", b"b").await;
    let (status, moved) = f
        .call("POST", "/folders/trash", &member, json!({"path":"docs"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(moved["trashed"], 2);
    println!("folder trash included one file added since directory confirmation");
}

#[tokio::test]
async fn round2_abort_after_assembly_leaves_untracked_bytes() {
    use crate::object_layer::{Completion, UploadStatus};

    let mut f = Fixture::new();
    let storage = Arc::new(ObjectStorage::in_memory());
    let records = Arc::new(InMemoryObjectRecords::from_store(&f.store));
    f.state.objects = Arc::new(ObjectLayer::new(
        storage.clone(),
        records,
        ObjectLimits::default(),
    ));
    let member = f.grant(MEMBER);
    let (status, reserved) = f
        .reserve(
            &member,
            "assemble.txt",
            b"ordinary",
            json!({"mustNotExist": true}),
            "assembly",
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    f.send_parts(&member, &reserved, b"ordinary").await;
    let id = reserved["upload"]["id"].as_str().unwrap();
    let layer = &f.state.objects;
    let Completion::Ready(upload, parts) = layer
        .records()
        .begin_completion(ORG, id, (f.state.now)())
        .await
        .unwrap()
    else {
        panic!("expected an unfinished upload ready for assembly")
    };
    storage
        .complete_parts(
            &upload.storage_key,
            &upload.storage_upload_id,
            parts.into_iter().map(|part| part.storage_part_id).collect(),
        )
        .await
        .unwrap();
    let aborted = layer.abort(ORG, id, (f.state.now)()).await.unwrap();
    assert_eq!(aborted.status, UploadStatus::Aborted);
    assert!(layer.complete(ORG, id, (f.state.now)()).await.is_err());
    f.advance(2 * DAY_MS);
    layer.reap((f.state.now)()).await.unwrap();
    assert!(layer.read_key(&upload.storage_key, None).await.is_ok());
    assert_eq!(
        layer.records().usage(ORG, WS).await.unwrap().object_count,
        0
    );
    println!("assembled bytes survived Abort and reaping while zero objects were recorded");
}
