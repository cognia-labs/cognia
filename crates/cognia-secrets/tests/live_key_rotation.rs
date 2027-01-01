//! Rotating the store a process is running on. In a test binary of its own: the
//! store is one per process, and so are the key sources it reads.

use cognia_secrets::secret_store::{
    self, check_next_headless_boot, configured_key_opens_store, rotate_open_store, MASTER_KEY_ENV,
    MASTER_KEY_DIR_ENV,
};

#[test]
fn a_running_process_keeps_writing_what_its_next_start_can_read() {
    let data = std::env::temp_dir().join(format!("cognia-key-rotation-{}", std::process::id()));
    let keys = data.join("versions");
    std::fs::create_dir_all(&keys).unwrap();
    for (version, byte) in [("v1", "11"), ("v2", "22")] {
        std::fs::write(keys.join(format!("{version}.key")), byte.repeat(32)).unwrap();
    }
    std::env::set_var(MASTER_KEY_ENV, "11".repeat(32));
    std::env::set_var(MASTER_KEY_DIR_ENV, &keys);
    secret_store::init_headless(&data).unwrap();
    secret_store::set("com.cognia.test", "before", "one").unwrap();

    rotate_open_store(&data, "v2").unwrap();
    secret_store::set("com.cognia.test", "after", "two").unwrap();
    // Nobody changed the configured key, and nothing written since went back to it.
    assert!(!configured_key_opens_store(&data).unwrap());
    check_next_headless_boot(&data).unwrap();
    for (account, value) in [("before", "one"), ("after", "two")] {
        assert_eq!(
            secret_store::get("com.cognia.test", account).unwrap().as_deref(),
            Some(value)
        );
    }
    // Repeated, as a redelivered operation does.
    rotate_open_store(&data, "v2").unwrap();

    // A version whose file the next start would not find does not take over.
    assert!(rotate_open_store(&data, "v9").is_err());
    std::env::set_var(MASTER_KEY_ENV, "22".repeat(32));
    assert!(configured_key_opens_store(&data).unwrap());
    std::fs::remove_dir_all(&data).unwrap();
}
