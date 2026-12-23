//! `ctx.db`: one SQLite database per plugin, in the plugin's data folder
//! ([`crate::plugin_data`]).
//!
//! Single statements and table DDL run on the plugin's cached connection. Each
//! `beginTransaction` gets a connection of its own, registered under
//! `(plugin_id, txId)`. That entry is the transaction: dropping it rolls back,
//! which is how a revoked grant, a stopped plugin or an account switch ends it.
//! The author-facing contract is `PluginDatabaseAPI` in
//! `packages/plugin-contract/src/types/plugin/plugin.ts`.

use std::collections::HashMap;
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use parking_lot::Mutex;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

use crate::api_bridge::{payload_str, PluginApiError};
use crate::PluginRuntimeState;

type DbResult<T> = std::result::Result<T, PluginApiError>;

const MAX_CONCURRENT_DB_TXS_PER_PLUGIN: usize = 16;
/// A transaction that runs no statement for this long is rolled back by the
/// plugin's next `ctx.db` call. Its callback hung or its window is gone, and
/// until then it may hold the write lock.
const MAX_DB_TX_IDLE: Duration = Duration::from_secs(60);
/// How long one statement may hold its connection.
const MAX_DB_STATEMENT_TIME: Duration = Duration::from_secs(30);
/// About how much one query may return. Rows are built in memory before they
/// cross to the plugin, so this also bounds that memory.
const MAX_DB_RESULT_BYTES: usize = 16 * 1024 * 1024;
/// The one key of a BLOB on the wire, in parameters and in rows.
const BLOB_KEY: &str = "$blob";
/// Pragmas whose effect leaves the plugin's own database: a path SQLite writes
/// to, or a limit on every SQLite connection in this process.
const OUTSIDE_PRAGMAS: [&str; 5] = [
    "temp_store_directory",
    "data_store_directory",
    "lock_proxy_file",
    "hard_heap_limit",
    "soft_heap_limit",
];

pub(crate) type Transactions = HashMap<(String, String), Arc<Transaction>>;

pub(crate) struct Transaction {
    /// `None` while the connection opens and after the transaction ended.
    connection: Mutex<Option<Connection>>,
    last_used: Mutex<Instant>,
}

impl Transaction {
    fn reserved() -> Self {
        Self {
            connection: Mutex::new(None),
            last_used: Mutex::new(Instant::now()),
        }
    }

    fn is_abandoned(&self) -> bool {
        // Held: a statement is running right now.
        self.connection.try_lock().is_some() && self.last_used.lock().elapsed() > MAX_DB_TX_IDLE
    }
}

/// Keeps a plugin's SQL inside its own database. SQLite asks this while it
/// compiles a statement, so a refused one has no effect, not even through
/// `query`, where `ATTACH` counts as a read.
fn authorize(context: AuthContext<'_>) -> Authorization {
    let allowed = match context.action {
        // `VACUUM` attaches the empty name, a private temporary database.
        // `VACUUM INTO` attaches the file it writes.
        AuthAction::Attach { filename } => matches!(filename, "" | ":memory:"),
        // `ATTACH ?` or an expression: the file is unknown until it runs.
        AuthAction::Unknown { code, .. } => code != rusqlite::ffi::SQLITE_ATTACH,
        AuthAction::Pragma { pragma_name, .. } => !OUTSIDE_PRAGMAS
            .iter()
            .any(|name| pragma_name.eq_ignore_ascii_case(name)),
        _ => true,
    };
    if allowed {
        Authorization::Allow
    } else {
        Authorization::Deny
    }
}

/// Every connection that runs plugin SQL comes from here.
fn open_connection(state: &PluginRuntimeState, plugin_id: &str) -> DbResult<Connection> {
    if state.active_account.read().is_none() {
        return Err(PluginApiError::permission_denied(
            "plugin account is locked or unbound",
        ));
    }
    let directory = crate::plugin_data::data_dir(state, plugin_id)
        .map_err(|error| PluginApiError::internal(format!("db: open data folder: {error}")))?;
    cognia_core::sqlite::open_configured(
        directory.join(crate::plugin_data::PLUGIN_DB),
        cognia_core::sqlite::SqliteOpenProfile::DurableFull,
    )
    .and_then(|connection| {
        connection.authorizer(Some(authorize))?;
        Ok(connection)
    })
    .map_err(|e| PluginApiError::internal(format!("db: open: {e}")))
}

/// Get-or-open the plugin's cached non-transactional connection.
pub(crate) fn plugin_db_connection(
    state: &PluginRuntimeState,
    plugin_id: &str,
) -> DbResult<Arc<Mutex<Connection>>> {
    // Keep revocation ordered before cache clearing, including cold opens.
    let account = state.active_account.read();
    if account.is_none() {
        return Err(PluginApiError::permission_denied(
            "plugin account is locked or unbound",
        ));
    }
    if let Some(conn) = state.db_connections.read().get(plugin_id).cloned() {
        return Ok(conn);
    }
    drop(account);
    // Open the database file outside the global `db_connections` write lock so
    // slow disk I/O / WAL recovery for one plugin never stalls other plugins.
    let conn = open_connection(state, plugin_id)?;
    let candidate = Arc::new(Mutex::new(conn));
    let mut connections = state.db_connections.write();
    if let Some(existing) = connections.get(plugin_id).cloned() {
        return Ok(existing);
    }
    connections.insert(plugin_id.to_string(), candidate.clone());
    Ok(candidate)
}

/// `{ "$blob": "<base64>" }` binds as a BLOB. Any other object or array is
/// stored as its JSON text.
fn json_to_sql(value: &Value) -> DbResult<SqlValue> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) => n
            .as_i64()
            .map(SqlValue::Integer)
            .unwrap_or_else(|| SqlValue::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Object(fields) if fields.len() == 1 => {
            match fields.get(BLOB_KEY).and_then(Value::as_str) {
                Some(encoded) => SqlValue::Blob(
                    base64::engine::general_purpose::STANDARD
                        .decode(encoded)
                        .map_err(|e| PluginApiError::invalid(format!("db: blob base64: {e}")))?,
                ),
                None => SqlValue::Text(value.to_string()),
            }
        }
        other => SqlValue::Text(other.to_string()),
    })
}

fn sql_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => {
            json!({ BLOB_KEY: base64::engine::general_purpose::STANDARD.encode(b) })
        }
    }
}

fn db_params(payload: &Value) -> DbResult<Vec<SqlValue>> {
    payload
        .get("params")
        .and_then(Value::as_array)
        .map(|params| params.iter().map(json_to_sql).collect())
        .unwrap_or_else(|| Ok(Vec::new()))
}

/// The upper-cased words of a statement that are not inside parentheses,
/// quotes or comments.
fn top_level_words(sql: &str) -> impl Iterator<Item = String> + '_ {
    let bytes = sql.as_bytes();
    let (mut at, mut depth) = (0_usize, 0_usize);
    let after = move |from: usize, needle: &str| {
        sql.get(from..)
            .and_then(|rest| rest.find(needle))
            .map_or(bytes.len(), |found| from + found + needle.len())
    };
    std::iter::from_fn(move || {
        while at < bytes.len() {
            match bytes[at] {
                b'-' if bytes.get(at + 1) == Some(&b'-') => at = after(at, "\n"),
                b'/' if bytes.get(at + 1) == Some(&b'*') => at = after(at + 2, "*/"),
                // A doubled quote reads as two strings in a row, both skipped.
                b'\'' => at = after(at + 1, "'"),
                b'"' => at = after(at + 1, "\""),
                b'`' => at = after(at + 1, "`"),
                b'[' => at = after(at + 1, "]"),
                b'(' => {
                    depth += 1;
                    at += 1;
                }
                b')' => {
                    depth = depth.saturating_sub(1);
                    at += 1;
                }
                byte if byte.is_ascii_alphabetic() || byte == b'_' || !byte.is_ascii() => {
                    let start = at;
                    while bytes.get(at).is_some_and(|byte| {
                        byte.is_ascii_alphanumeric()
                            || matches!(byte, b'_' | b'$')
                            || !byte.is_ascii()
                    }) {
                        at += 1;
                    }
                    if depth == 0 {
                        return Some(sql[start..at].to_ascii_uppercase());
                    }
                }
                _ => at += 1,
            }
        }
        None
    })
}

fn ends_transaction(sql: &str) -> bool {
    let mut words = top_level_words(sql);
    match words.next().as_deref() {
        Some("COMMIT" | "END") => true,
        Some("ROLLBACK") => !words.any(|word| word == "TO"),
        _ => false,
    }
}

fn is_insert(sql: &str) -> bool {
    let mut words = top_level_words(sql);
    match words.next().as_deref() {
        Some("INSERT" | "REPLACE") => true,
        Some("WITH") => words
            .find(|word| {
                matches!(
                    word.as_str(),
                    "SELECT" | "VALUES" | "INSERT" | "REPLACE" | "UPDATE" | "DELETE"
                )
            })
            .is_some_and(|word| matches!(word.as_str(), "INSERT" | "REPLACE")),
        _ => false,
    }
}

/// Run `work`, interrupting whatever statement it still has running on `conn`
/// after [`MAX_DB_STATEMENT_TIME`].
fn within_statement_time<T>(conn: &Connection, limit: Duration, work: impl FnOnce() -> T) -> T {
    let statement = conn.get_interrupt_handle();
    let (running, finished) = channel::<()>();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            if finished.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
                statement.interrupt();
            }
        });
        let result = work();
        drop(running);
        result
    })
}

fn sql_error(op: &str, error: &rusqlite::Error) -> PluginApiError {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
        return PluginApiError::invalid(format!(
            "db:{op} was stopped after {} seconds; narrow it or split it into batches",
            MAX_DB_STATEMENT_TIME.as_secs()
        ));
    }
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::AuthorizationForStatementDenied) {
        return PluginApiError::invalid(format!(
            "db:{op} may only use this plugin's own database: it cannot attach or VACUUM INTO \
             another file, or set {}",
            OUTSIDE_PRAGMAS.join(", ")
        ));
    }
    PluginApiError::invalid(format!("db:{op}: {error}"))
}

/// `may_write` answers whether the plugin holds `database:write`; the gateway
/// has only checked `database:read`, and `DELETE … RETURNING` is a query too.
fn run_query(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
    max_bytes: usize,
    may_write: impl FnOnce() -> bool,
) -> DbResult<Value> {
    let mut stmt = conn.prepare(sql).map_err(|e| sql_error("query", &e))?;
    if !stmt.readonly() && !may_write() {
        return Err(PluginApiError::permission_denied(
            "db:query with a statement that writes requires permission database:write",
        ));
    }
    let col_names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    if let Some(repeated) = col_names
        .iter()
        .enumerate()
        .find_map(|(i, name)| col_names[..i].contains(name).then_some(name))
    {
        return Err(PluginApiError::invalid(format!(
            "db:query returns more than one column named \"{repeated}\", and a row holds one value \
             per name; give each an alias, for example SELECT a.id AS a_id, b.id AS b_id"
        )));
    }
    let mut rows = stmt
        .query(rusqlite::params_from_iter(params))
        .map_err(|e| sql_error("query", &e))?;
    let mut out: Vec<Value> = Vec::new();
    let mut bytes = 0_usize;
    while let Some(row) = rows.next().map_err(|e| sql_error("query", &e))? {
        let mut obj = serde_json::Map::new();
        for (i, name) in col_names.iter().enumerate() {
            let value = row.get_ref(i).map_err(|e| sql_error("query", &e))?;
            bytes += name.len()
                + match value {
                    ValueRef::Text(text) => text.len(),
                    ValueRef::Blob(blob) => blob.len() / 3 * 4,
                    _ => 8,
                };
            if bytes > max_bytes {
                return Err(PluginApiError {
                    details: Some(json!({ "reason": "RESULT_TOO_LARGE", "maxBytes": max_bytes })),
                    ..PluginApiError::invalid(format!(
                        "db:query result is larger than {max_bytes} bytes; read it in pages, for \
                         example WHERE id > ? ORDER BY id LIMIT 500"
                    ))
                });
            }
            obj.insert(name.clone(), sql_to_json(value));
        }
        out.push(Value::Object(obj));
    }
    Ok(Value::Array(out))
}

fn run_execute(conn: &Connection, sql: &str, params: &[SqlValue]) -> DbResult<Value> {
    let mut stmt = conn.prepare(sql).map_err(|e| sql_error("execute", &e))?;
    // Refused before it runs: stepping it would apply an `INSERT … RETURNING`
    // and then report a failure.
    if stmt.column_count() > 0 {
        return Err(PluginApiError::invalid(
            "db:execute runs statements that return no rows; run this one with db:query",
        ));
    }
    let (previous_id, previous_total) = (conn.last_insert_rowid(), conn.total_changes());
    let changes = stmt
        .execute(rusqlite::params_from_iter(params))
        .map_err(|e| sql_error("execute", &e))?;
    // SQLite keeps both the count and the last id per connection. A statement
    // that sets neither, such as DDL, an update for the id, or an upsert that
    // only updated, would report those of an earlier one.
    let affected = if conn.total_changes() == previous_total {
        0
    } else {
        changes
    };
    let mut result = json!({ "rowsAffected": affected });
    let id = conn.last_insert_rowid();
    if affected > 0
        && is_insert(sql)
        && (id != previous_id || !top_level_words(sql).any(|word| word == "CONFLICT"))
    {
        result["lastInsertId"] = json!(id);
    }
    Ok(result)
}

/// Quote a SQL identifier, rejecting embedded quotes / NULs so table and column
/// names from the manifest schema can't break out of the DDL.
fn quote_ident(name: &str) -> DbResult<String> {
    if name.is_empty() || name.contains('"') || name.contains('\0') {
        return Err(PluginApiError::invalid(format!(
            "invalid identifier: {name}"
        )));
    }
    Ok(format!("\"{name}\""))
}

fn quote_idents(names: &[&str]) -> DbResult<String> {
    Ok(names
        .iter()
        .map(|name| quote_ident(name))
        .collect::<DbResult<Vec<_>>>()?
        .join(", "))
}

fn sql_type_for(col_type: &str) -> &'static str {
    match col_type {
        "integer" | "boolean" => "INTEGER",
        "real" => "REAL",
        "blob" => "BLOB",
        _ => "TEXT",
    }
}

/// A column default, converted the way a parameter is and written as a
/// literal: DDL takes no parameters.
fn default_literal(value: &Value) -> DbResult<String> {
    Ok(match json_to_sql(value)? {
        SqlValue::Null => "NULL".into(),
        SqlValue::Integer(number) => number.to_string(),
        SqlValue::Real(number) => format!("{number:?}"),
        // SQLite reads a literal only up to its first NUL.
        SqlValue::Text(text) if text.contains('\0') => {
            return Err(PluginApiError::invalid(
                "createTable: a text default cannot contain a NUL character",
            ))
        }
        SqlValue::Text(text) => format!("'{}'", text.replace('\'', "''")),
        SqlValue::Blob(bytes) => format!("X'{}'", hex::encode(bytes)),
    })
}

fn build_create_table(name: &str, schema: &Value) -> DbResult<String> {
    let table = quote_ident(name)?;
    let columns = schema
        .get("columns")
        .and_then(Value::as_array)
        .ok_or_else(|| PluginApiError::invalid("createTable: schema.columns must be an array"))?;
    if columns.is_empty() {
        return Err(PluginApiError::invalid(
            "createTable: schema.columns is empty",
        ));
    }
    let mut col_defs: Vec<String> = Vec::new();
    for col in columns {
        let col_name = col
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginApiError::invalid("createTable: column missing name"))?;
        let col_type = col.get("type").and_then(Value::as_str).unwrap_or("text");
        let mut def = format!("{} {}", quote_ident(col_name)?, sql_type_for(col_type));
        if col.get("nullable").and_then(Value::as_bool) == Some(false) {
            def.push_str(" NOT NULL");
        }
        if col.get("unique").and_then(Value::as_bool) == Some(true) {
            def.push_str(" UNIQUE");
        }
        if let Some(default) = col.get("default") {
            def.push_str(" DEFAULT ");
            def.push_str(&default_literal(default)?);
        }
        col_defs.push(def);
    }
    if let Some(pk) = schema.get("primaryKey") {
        let pk_cols: Vec<&str> = match pk {
            Value::String(s) => vec![s],
            Value::Array(arr) => arr.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !pk_cols.is_empty() {
            col_defs.push(format!("PRIMARY KEY ({})", quote_idents(&pk_cols)?));
        }
    }
    Ok(format!(
        "CREATE TABLE IF NOT EXISTS {table} ({})",
        col_defs.join(", ")
    ))
}

struct TableIndex<'a> {
    name: &'a str,
    columns: Vec<&'a str>,
    unique: bool,
}

fn declared_indexes(schema: &Value) -> DbResult<Vec<TableIndex<'_>>> {
    let Some(indexes) = schema.get("indexes").filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    indexes
        .as_array()
        .ok_or_else(|| PluginApiError::invalid("createTable: schema.indexes must be an array"))?
        .iter()
        .map(|index| {
            let name = index.get("name").and_then(Value::as_str);
            let columns = index.get("columns").and_then(Value::as_array).map(|list| {
                list.iter()
                    .map(Value::as_str)
                    .collect::<Option<Vec<_>>>()
                    .unwrap_or_default()
            });
            match (name, columns) {
                (Some(name), Some(columns)) if !columns.is_empty() => Ok(TableIndex {
                    name,
                    columns,
                    unique: index.get("unique").and_then(Value::as_bool) == Some(true),
                }),
                _ => Err(PluginApiError::invalid(
                    "createTable: every index needs a name and at least one column",
                )),
            }
        })
        .collect()
}

/// Create the table and its indexes, or neither. An existing table keeps its
/// columns and gets the indexes it lacks, so a table made before indexes were
/// honored is repaired by the same call.
fn create_table(conn: &mut Connection, name: &str, schema: &Value) -> DbResult<()> {
    let table_sql = build_create_table(name, schema)?;
    let indexes = declared_indexes(schema)?;
    let failed = |e: rusqlite::Error| sql_error("createTable", &e);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failed)?;
    tx.execute_batch(&table_sql).map_err(failed)?;
    for index in &indexes {
        tx.execute_batch(&format!(
            "CREATE {}INDEX IF NOT EXISTS {} ON {} ({})",
            if index.unique { "UNIQUE " } else { "" },
            quote_ident(index.name)?,
            quote_ident(name)?,
            quote_idents(&index.columns)?,
        ))
        .map_err(|e| {
            PluginApiError::invalid(format!("db:createTable index {}: {e}", index.name))
        })?;
        if !index_matches(&tx, name, index).map_err(failed)? {
            return Err(PluginApiError::invalid(format!(
                "db:createTable: index {} was not created as declared; either another index has \
                 that name, or the table has no such column",
                index.name
            )));
        }
    }
    tx.commit().map_err(failed)
}

/// `IF NOT EXISTS` looks at the name alone, and SQLite reads the quoted name of
/// a column that does not exist as a string and indexes that constant.
fn index_matches(conn: &Connection, table: &str, index: &TableIndex<'_>) -> rusqlite::Result<bool> {
    let unique: Option<bool> = conn
        .query_row(
            "SELECT \"unique\" FROM pragma_index_list(?1) WHERE name = ?2 COLLATE NOCASE",
            (table, index.name),
            |row| row.get(0),
        )
        .optional()?;
    let columns = conn
        .prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")?
        .query_map([index.name], |row| row.get::<_, Option<String>>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(unique == Some(index.unique)
        && columns.len() == index.columns.len()
        && columns.iter().zip(&index.columns).all(|(found, wanted)| {
            found
                .as_deref()
                .is_some_and(|found| found.eq_ignore_ascii_case(wanted))
        }))
}

fn unknown_transaction(op: &str, tx_id: &str) -> PluginApiError {
    PluginApiError::invalid(format!("db:{op} unknown or closed txId: {tx_id}"))
}

/// Reserve the slot, then open the connection. Checking and reserving under
/// one lock is what makes the limit hold for transactions begun together.
fn begin_transaction(state: &PluginRuntimeState, plugin_id: &str, tx_id: String) -> DbResult<()> {
    let key = (plugin_id.to_string(), tx_id);
    let slot = Arc::new(Transaction::reserved());
    {
        let mut transactions = state.db_transactions.write();
        if transactions.contains_key(&key) {
            return Err(PluginApiError::invalid(format!(
                "db:beginTransaction duplicate txId: {}",
                key.1
            )));
        }
        if transactions
            .keys()
            .filter(|(owner, _)| owner == plugin_id)
            .count()
            >= MAX_CONCURRENT_DB_TXS_PER_PLUGIN
        {
            return Err(PluginApiError::invalid(format!(
                "db:beginTransaction exceeded concurrent transaction limit ({MAX_CONCURRENT_DB_TXS_PER_PLUGIN})"
            )));
        }
        transactions.insert(key.clone(), Arc::clone(&slot));
    }
    let opened = open_connection(state, plugin_id).and_then(|conn| {
        conn.execute_batch("BEGIN")
            .map_err(|e| sql_error("beginTransaction", &e))?;
        Ok(conn)
    });
    let mut transactions = state.db_transactions.write();
    // The slot is gone when the grant, the plugin or the account ended while
    // the database was opening.
    let reserved = transactions
        .get(&key)
        .is_some_and(|held| Arc::ptr_eq(held, &slot));
    match opened {
        Ok(conn) if reserved => {
            *slot.connection.lock() = Some(conn);
            Ok(())
        }
        Ok(_) => Err(unknown_transaction("beginTransaction", &key.1)),
        Err(error) => {
            if reserved {
                transactions.remove(&key);
            }
            Err(error)
        }
    }
}

/// Run one statement in a transaction. When the transaction is over afterwards
/// the handle ends with it: SQLite is back in autocommit then, and a later
/// statement on that connection would be saved on its own.
fn run_in_transaction(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    tx_id: String,
    sql: &str,
    work: impl FnOnce(&Connection) -> DbResult<Value>,
) -> DbResult<Value> {
    if ends_transaction(sql) {
        return Err(PluginApiError::invalid(format!(
            "db:{op}: the host commits when the transaction callback resolves and rolls back when \
             it rejects; a statement cannot end the transaction"
        )));
    }
    let key = (plugin_id.to_string(), tx_id);
    let slot = state
        .db_transactions
        .read()
        .get(&key)
        .cloned()
        .ok_or_else(|| unknown_transaction(op, &key.1))?;
    let mut held = slot.connection.lock();
    let conn = held
        .as_ref()
        .ok_or_else(|| unknown_transaction(op, &key.1))?;
    let result = within_statement_time(conn, MAX_DB_STATEMENT_TIME, || work(conn));
    *slot.last_used.lock() = Instant::now();
    if !conn.is_autocommit() {
        return result;
    }
    *held = None;
    drop(held);
    let mut transactions = state.db_transactions.write();
    if transactions
        .get(&key)
        .is_some_and(|current| Arc::ptr_eq(current, &slot))
    {
        transactions.remove(&key);
    }
    let cause = result
        .err()
        .map_or_else(|| format!("db:{op}"), |error| error.message);
    Err(PluginApiError {
        details: Some(json!({ "reason": "TRANSACTION_ENDED" })),
        ..PluginApiError::invalid(format!(
            "{cause}; SQLite rolled the whole transaction back and it is closed"
        ))
    })
}

/// End what the plugin may no longer hold. Runs before every `ctx.db` call and
/// for every refused one, so the call that needs the write lock is the call
/// that frees it. A plugin's database is only ever contended by the plugin.
pub(crate) fn end_stale_transactions(state: &PluginRuntimeState, plugin_id: &str) {
    let owned = |key: &(String, String)| key.0 == plugin_id;
    if !state.db_transactions.read().keys().any(owned) {
        return;
    }
    if state.has_permission(plugin_id, "database:write") {
        state
            .db_transactions
            .write()
            .retain(|key, transaction| !owned(key) || !transaction.is_abandoned());
    } else {
        state.end_db_transactions(plugin_id);
    }
}

pub(crate) fn handle_db(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> DbResult<Value> {
    let may_write = || state.has_permission(plugin_id, "database:write");
    match op {
        "beginTransaction" => {
            let tx_id = payload_str(payload, "txId")?;
            if tx_id.trim().is_empty() {
                return Err(PluginApiError::invalid(
                    "db:beginTransaction requires non-empty txId",
                ));
            }
            begin_transaction(state, plugin_id, tx_id).map(|()| Value::Null)
        }
        "txQuery" | "txExecute" => {
            let tx_id = payload_str(payload, "txId")?;
            let sql = payload_str(payload, "sql")?;
            let params = db_params(payload)?;
            run_in_transaction(state, plugin_id, op, tx_id, &sql, |conn| {
                if op == "txQuery" {
                    run_query(conn, &sql, &params, MAX_DB_RESULT_BYTES, may_write)
                } else {
                    run_execute(conn, &sql, &params)
                }
            })
        }
        "commit" => {
            let tx_id = payload_str(payload, "txId")?;
            let slot = state
                .db_transactions
                .write()
                .remove(&(plugin_id.to_string(), tx_id.clone()))
                .ok_or_else(|| unknown_transaction(op, &tx_id))?;
            let conn = slot
                .connection
                .lock()
                .take()
                .ok_or_else(|| unknown_transaction(op, &tx_id))?;
            // On failure the connection closes here, which rolls back.
            conn.execute_batch("COMMIT")
                .map_err(|e| sql_error("commit", &e))?;
            Ok(Value::Null)
        }
        // Also succeeds when the host ended the transaction first: either way
        // nothing it wrote is kept.
        "rollback" => {
            let tx_id = payload_str(payload, "txId")?;
            let slot = state
                .db_transactions
                .write()
                .remove(&(plugin_id.to_string(), tx_id));
            if let Some(slot) = slot {
                // Waits for a statement still running on it.
                drop(slot.connection.lock().take());
            }
            Ok(Value::Null)
        }
        "query" | "execute" => {
            let sql = payload_str(payload, "sql")?;
            let params = db_params(payload)?;
            let conn_handle = plugin_db_connection(state, plugin_id)?;
            let conn = conn_handle.lock();
            let result = within_statement_time(&conn, MAX_DB_STATEMENT_TIME, || {
                if op == "query" {
                    run_query(&conn, &sql, &params, MAX_DB_RESULT_BYTES, may_write)
                } else {
                    run_execute(&conn, &sql, &params)
                }
            });
            if conn.is_autocommit() {
                return result;
            }
            // `BEGIN` or `SAVEPOINT` would hold the write lock and put every
            // later single statement into a transaction nobody commits.
            conn.execute_batch("ROLLBACK")
                .map_err(|e| sql_error(op, &e))?;
            Err(PluginApiError::invalid(format!(
                "db:{op} cannot open a transaction; use ctx.db.transaction"
            )))
        }
        "createTable" => {
            let name = payload_str(payload, "name")?;
            let schema = payload.get("schema").cloned().unwrap_or(Value::Null);
            let conn_handle = plugin_db_connection(state, plugin_id)?;
            create_table(&mut conn_handle.lock(), &name, &schema)?;
            Ok(Value::Null)
        }
        "dropTable" => {
            let name = payload_str(payload, "name")?;
            plugin_db_connection(state, plugin_id)?
                .lock()
                .execute_batch(&format!("DROP TABLE IF EXISTS {}", quote_ident(&name)?))
                .map_err(|e| sql_error(op, &e))?;
            Ok(Value::Null)
        }
        "tableExists" => {
            let name = payload_str(payload, "name")?;
            // SQLite resolves names without regard to ASCII case.
            let exists = plugin_db_connection(state, plugin_id)?
                .lock()
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 COLLATE NOCASE LIMIT 1",
                    [&name],
                    |_| Ok(true),
                )
                .optional()
                .map_err(|e| PluginApiError::internal(format!("db:tableExists: {e}")))?
                .unwrap_or(false);
            Ok(Value::Bool(exists))
        }
        _ => Err(PluginApiError::not_supported(&format!("db:{op}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_bridge::{plugin_api_invoke_for_state, PluginApiInvokeRequest};
    use crate::{PermissionGrant, PluginRecord, PluginRuntimeSnapshot};
    use tempfile::TempDir;

    fn grant(state: &PluginRuntimeState, permissions: &[&str], expires_at: Option<&str>) {
        let grants = permissions
            .iter()
            .map(|permission| PermissionGrant {
                plugin_id: "demo".into(),
                permission: (*permission).into(),
                granted_by: "test".into(),
                granted_at: chrono::Utc::now().to_rfc3339(),
                expires_at: expires_at.map(str::to_owned),
            })
            .collect();
        state.permissions.write().insert("demo".into(), grants);
    }

    /// A plugin with both grants and `items(id INTEGER PRIMARY KEY, name TEXT)`.
    fn state_with_items(tmp: &TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(tmp.path().join("plugins"));
        state.activate_account("acct_test").unwrap();
        let snapshot = PluginRuntimeSnapshot {
            plugin_id: "demo".into(),
            version: "1.0.0".into(),
            status: "enabled".into(),
            last_error: None,
            loaded_at: None,
            install_path: String::new(),
        };
        let runtime_state = Value::Null;
        state.plugins.write().insert(
            "demo".into(),
            PluginRecord {
                snapshot,
                runtime_state,
            },
        );
        grant(&state, &["database:read", "database:write"], None);
        execute(
            &state,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)",
        )
        .unwrap();
        state
    }

    fn execute(state: &PluginRuntimeState, sql: &str) -> DbResult<Value> {
        handle_db(state, "demo", "execute", &json!({ "sql": sql }))
    }

    fn query(state: &PluginRuntimeState, sql: &str) -> DbResult<Value> {
        handle_db(state, "demo", "query", &json!({ "sql": sql }))
    }

    fn create(state: &PluginRuntimeState, name: &str, schema: Value) -> DbResult<Value> {
        let payload = json!({ "name": name, "schema": schema });
        handle_db(state, "demo", "createTable", &payload)
    }

    /// `op` on the transaction named "tx".
    fn tx(state: &PluginRuntimeState, op: &str, sql: &str) -> DbResult<Value> {
        handle_db(state, "demo", op, &json!({ "txId": "tx", "sql": sql }))
    }

    /// The same call through the gateway and its permission check. `Err` holds
    /// the error code.
    async fn invoke(
        state: &PluginRuntimeState,
        api: &str,
        payload: Value,
    ) -> std::result::Result<Value, String> {
        let response = plugin_api_invoke_for_state(
            state,
            PluginApiInvokeRequest {
                sdk_version: "2.0.0".into(),
                plugin_id: "demo".into(),
                request_id: "request".into(),
                api: api.into(),
                payload,
            },
        )
        .await
        .unwrap();
        match response.error {
            Some(error) => Err(error.code),
            None => Ok(response.data.unwrap_or(Value::Null)),
        }
    }

    /// The ids on disk, read the way a restarted host reads them.
    fn saved_ids(state: &PluginRuntimeState) -> Vec<i64> {
        Connection::open(state.plugin_host_state_dir("demo").join("data/plugin.db"))
            .unwrap()
            .prepare("SELECT id FROM items ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    /// N04: `OR ROLLBACK` ends the transaction inside SQLite. Statements sent
    /// afterwards used to be saved one by one while the plugin saw a failed
    /// transaction.
    #[test]
    fn a_statement_that_rolls_the_transaction_back_closes_it() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        execute(&state, "INSERT INTO items VALUES (1, 'kept')").unwrap();
        execute(
            &state,
            "CREATE TRIGGER guard BEFORE INSERT ON items WHEN NEW.id = 9
             BEGIN SELECT RAISE(ROLLBACK, 'nine is refused'); END",
        )
        .unwrap();
        for ending in [
            "INSERT OR ROLLBACK INTO items VALUES (1, 'again')",
            "INSERT INTO items VALUES (9, 'trigger')",
        ] {
            tx(&state, "beginTransaction", "").unwrap();
            tx(&state, "txExecute", "INSERT INTO items VALUES (2, 'lost')").unwrap();
            let error = tx(&state, "txExecute", ending).unwrap_err();
            assert_eq!(
                error.details,
                Some(json!({ "reason": "TRANSACTION_ENDED" })),
                "{ending}"
            );
            assert!(tx(&state, "txExecute", "INSERT INTO items VALUES (3, 'late')").is_err());
            assert!(tx(&state, "commit", "").is_err());
            assert!(state.db_transactions.read().is_empty());
            assert_eq!(saved_ids(&state), [1], "{ending}");
        }
    }

    #[test]
    fn an_ordinary_statement_error_leaves_the_transaction_open() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        tx(&state, "beginTransaction", "").unwrap();
        tx(&state, "txExecute", "INSERT INTO items VALUES (1, 'a')").unwrap();
        let error = tx(&state, "txExecute", "INSERT INTO items VALUES (1, 'b')").unwrap_err();
        assert_eq!(error.details, None);
        tx(&state, "txExecute", "INSERT INTO items VALUES (2, 'c')").unwrap();
        tx(&state, "commit", "").unwrap();
        assert_eq!(saved_ids(&state), [1, 2]);
    }

    #[test]
    fn transaction_control_belongs_to_the_host_but_savepoints_do_not() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        tx(&state, "beginTransaction", "").unwrap();
        tx(&state, "txExecute", "INSERT INTO items VALUES (1, 'a')").unwrap();
        for sql in [
            "COMMIT",
            " end transaction",
            "/* done */ ROLLBACK",
            "-- done\ncommit;",
        ] {
            for op in ["txExecute", "txQuery"] {
                assert!(tx(&state, op, sql).is_err(), "{op} {sql}");
            }
        }
        for sql in [
            "SAVEPOINT step",
            "INSERT INTO items VALUES (2, 'undone')",
            "ROLLBACK TRANSACTION TO SAVEPOINT step",
            "RELEASE step",
        ] {
            tx(&state, "txExecute", sql).unwrap();
        }
        assert_eq!(saved_ids(&state), [0_i64; 0]);
        tx(&state, "commit", "").unwrap();
        assert_eq!(saved_ids(&state), [1]);
    }

    /// On the shared connection it would put every later statement into a
    /// transaction nobody commits.
    #[test]
    fn a_single_statement_cannot_open_a_transaction() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        for sql in ["BEGIN IMMEDIATE", "SAVEPOINT step"] {
            assert!(execute(&state, sql).is_err(), "{sql}");
        }
        execute(&state, "INSERT INTO items VALUES (1, 'a')").unwrap();
        assert_eq!(saved_ids(&state), [1]);
    }

    /// N05: the host ends the transaction itself, because the plugin that must
    /// not commit any more may not be allowed to roll back either.
    #[tokio::test]
    async fn losing_the_write_grant_rolls_back_and_frees_the_database() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let id = json!({ "txId": "tx" });
        let insert = json!({ "txId": "tx", "sql": "INSERT INTO items VALUES (1, 'a')" });
        for revoked in [true, false] {
            grant(&state, &["database:read", "database:write"], None);
            invoke(&state, "db:beginTransaction", id.clone())
                .await
                .unwrap();
            invoke(&state, "db:txExecute", insert.clone())
                .await
                .unwrap();
            if revoked {
                crate::permissions::revoke_permission_for_state(
                    &state,
                    "demo".into(),
                    "database:write".into(),
                    None,
                )
                .unwrap();
                assert!(state.db_transactions.read().is_empty());
            } else {
                grant(
                    &state,
                    &["database:read", "database:write"],
                    Some("2000-01-01T00:00:00Z"),
                );
            }
            assert_eq!(
                invoke(&state, "db:commit", id.clone()).await,
                Err("PERMISSION_DENIED".into())
            );
            assert!(state.db_transactions.read().is_empty());
            // The write lock is free without any call the plugin still has to
            // make, and its late rollback is not an error.
            Connection::open(state.plugin_host_state_dir("demo").join("data/plugin.db"))
                .unwrap()
                .execute_batch("BEGIN IMMEDIATE; COMMIT;")
                .unwrap();
            assert_eq!(
                invoke(&state, "db:rollback", id.clone()).await,
                Ok(Value::Null)
            );
            assert_eq!(saved_ids(&state), [0_i64; 0]);
        }
    }

    #[tokio::test]
    async fn an_idle_transaction_is_ended_by_the_next_call() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        for id in ["tx", "busy"] {
            invoke(&state, "db:beginTransaction", json!({ "txId": id }))
                .await
                .unwrap();
        }
        tx(&state, "txExecute", "INSERT INTO items VALUES (1, 'a')").unwrap();
        *state.db_transactions.read()[&("demo".to_string(), "tx".to_string())]
            .last_used
            .lock() = Instant::now()
            .checked_sub(MAX_DB_TX_IDLE + Duration::from_secs(1))
            .unwrap();
        // This write needs the lock the idle transaction holds.
        invoke(
            &state,
            "db:execute",
            json!({ "sql": "INSERT INTO items VALUES (2, 'b')" }),
        )
        .await
        .unwrap();
        assert!(tx(&state, "commit", "").is_err());
        assert_eq!(state.db_transactions.read().len(), 1, "the other one stays");
        assert_eq!(saved_ids(&state), [2]);
    }

    #[test]
    fn a_rollback_of_an_ended_transaction_succeeds_and_a_commit_does_not() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        tx(&state, "rollback", "").unwrap();
        assert!(tx(&state, "commit", "").is_err());
    }

    /// N10
    #[test]
    fn transactions_begun_together_stay_within_the_limit() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let attempts = MAX_CONCURRENT_DB_TXS_PER_PLUGIN * 2;
        let together = std::sync::Barrier::new(attempts);
        let begun = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..attempts)
                .map(|index| {
                    let (state, together) = (&state, &together);
                    scope.spawn(move || {
                        together.wait();
                        let payload = json!({ "txId": format!("tx-{index}") });
                        handle_db(state, "demo", "beginTransaction", &payload).is_ok()
                    })
                })
                .collect();
            workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .filter(|begun| *begun)
                .count()
        });
        assert_eq!(begun, MAX_CONCURRENT_DB_TXS_PER_PLUGIN);
        assert_eq!(state.db_transactions.read().len(), begun);
    }

    #[test]
    fn a_failed_begin_gives_its_slot_back() {
        let tmp = TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().join("plugins"));
        state.activate_account("acct_test").unwrap();
        let data = state.plugin_host_state_dir("demo").join("data");
        std::fs::create_dir_all(data.parent().unwrap()).unwrap();
        std::fs::write(&data, "in the way").unwrap();
        assert!(tx(&state, "beginTransaction", "").is_err());
        assert!(state.db_transactions.read().is_empty());
        std::fs::remove_file(&data).unwrap();
        tx(&state, "beginTransaction", "").unwrap();
    }

    /// N06
    #[test]
    fn create_table_makes_the_declared_indexes_or_nothing() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let schema = |indexes: Value| {
            json!({
                "columns": [{ "name": "a", "type": "text" }, { "name": "b", "type": "integer" }],
                "indexes": indexes
            })
        };
        let both = schema(json!([
            { "name": "notes_a", "columns": ["a"] },
            { "name": "notes_a_b", "columns": ["a", "b"], "unique": true }
        ]));
        // A table from before indexes were honored gets them from the same call.
        execute(&state, "CREATE TABLE notes (a TEXT, b INTEGER)").unwrap();
        for _ in 0..2 {
            create(&state, "notes", both.clone()).unwrap();
        }
        assert_eq!(
            query(
                &state,
                "SELECT l.name, l.\"unique\" AS is_unique, group_concat(i.name) AS on_columns
                 FROM pragma_index_list('notes') l, pragma_index_info(l.name) i
                 GROUP BY l.name ORDER BY l.name"
            )
            .unwrap(),
            json!([
                { "name": "notes_a", "is_unique": 0, "on_columns": "a" },
                { "name": "notes_a_b", "is_unique": 1, "on_columns": "a,b" }
            ])
        );
        execute(&state, "INSERT INTO notes VALUES ('x', 1)").unwrap();
        assert!(execute(&state, "INSERT INTO notes VALUES ('x', 1)").is_err());

        // `IF NOT EXISTS` is satisfied by the name alone, on any table.
        for taken in [
            json!([{ "name": "notes_a", "columns": ["a"] }]),
            json!([{ "name": "missing", "columns": ["nope"] }]),
            json!([{ "name": "empty", "columns": [] }]),
        ] {
            assert!(create(&state, "other", schema(taken)).is_err());
            assert_eq!(
                handle_db(&state, "demo", "tableExists", &json!({ "name": "other" })).unwrap(),
                json!(false)
            );
        }
        let reversed = json!([{ "name": "notes_a_b", "columns": ["b", "a"], "unique": true }]);
        assert!(create(&state, "notes", schema(reversed)).is_err());
    }

    /// N07
    #[test]
    fn create_table_honors_defaults() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        create(
            &state,
            "settings",
            json!({ "columns": [
                { "name": "id", "type": "integer" },
                { "name": "label", "type": "text", "default": "it's", "nullable": false },
                { "name": "size", "type": "real", "default": 1.5 },
                { "name": "count", "type": "integer", "default": -3 },
                { "name": "enabled", "type": "boolean", "default": true },
                { "name": "note", "type": "text", "default": null },
                { "name": "bytes", "type": "blob", "default": { "$blob": "AAH/" } }
            ] }),
        )
        .unwrap();
        execute(&state, "INSERT INTO settings (id) VALUES (1)").unwrap();
        assert_eq!(
            query(&state, "SELECT * FROM settings").unwrap(),
            json!([{
                "id": 1, "label": "it's", "size": 1.5, "count": -3, "enabled": 1,
                "note": null, "bytes": { "$blob": "AAH/" }
            }])
        );
        let cut = json!({ "columns": [{ "name": "a", "type": "text", "default": "a\0b" }] });
        assert!(create(&state, "cut", cut).is_err());
    }

    /// N08: bytes used to be bound as the text `[0,1,255]`.
    #[test]
    fn blobs_have_one_form_in_parameters_and_rows() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        execute(&state, "CREATE TABLE files (id INTEGER, body BLOB)").unwrap();
        let bytes = json!({ "$blob": "AAH/" });
        let bind = |op: &str, sql: &str, value: Value| {
            let payload = json!({ "sql": sql, "params": [value] });
            handle_db(&state, "demo", op, &payload)
        };
        bind("execute", "INSERT INTO files VALUES (1, ?)", bytes.clone()).unwrap();
        assert_eq!(
            bind(
                "query",
                "SELECT body, typeof(body) AS kind, length(body) AS size FROM files WHERE body = ?",
                bytes.clone()
            )
            .unwrap(),
            json!([{ "body": bytes, "kind": "blob", "size": 3 }])
        );
        let echo = |value: Value| bind("query", "SELECT ? AS value", value);
        for (value, stored) in [
            (json!({ "a": 1 }), json!("{\"a\":1}")),
            (json!([0, 1]), json!("[0,1]")),
            (
                json!({ "$blob": "AAH/", "more": 1 }),
                json!("{\"$blob\":\"AAH/\",\"more\":1}"),
            ),
        ] {
            assert_eq!(echo(value).unwrap(), json!([{ "value": stored }]));
        }
        assert_eq!(
            echo(json!({ "$blob": "not base64" })).unwrap_err().code,
            "INVALID_REQUEST"
        );
    }

    /// N13
    #[test]
    fn execute_reports_only_what_its_own_statement_did() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        for (sql, expected) in [
            (
                "INSERT INTO items VALUES (7, 'a')",
                json!({ "rowsAffected": 1, "lastInsertId": 7 }),
            ),
            ("UPDATE items SET name = 'b'", json!({ "rowsAffected": 1 })),
            (
                "INSERT INTO items VALUES (7, 'c')
                 ON CONFLICT (id) DO UPDATE SET name = excluded.name",
                json!({ "rowsAffected": 1 }),
            ),
            (
                "INSERT INTO items VALUES (8, 'c')
                 ON CONFLICT (id) DO UPDATE SET name = excluded.name",
                json!({ "rowsAffected": 1, "lastInsertId": 8 }),
            ),
            (
                "INSERT OR IGNORE INTO items VALUES (7, 'd')",
                json!({ "rowsAffected": 0 }),
            ),
            (
                "WITH next(id) AS (SELECT max(id) + 1 FROM items)
                 INSERT INTO items SELECT id, 'insert' FROM next",
                json!({ "rowsAffected": 1, "lastInsertId": 9 }),
            ),
            (
                "WITH old(id) AS (SELECT 9) DELETE FROM items WHERE id IN (SELECT id FROM old)",
                json!({ "rowsAffected": 1 }),
            ),
            (
                "CREATE TABLE more (id INTEGER)",
                json!({ "rowsAffected": 0 }),
            ),
            (
                "REPLACE INTO items VALUES (7, 'e')",
                json!({ "rowsAffected": 1, "lastInsertId": 7 }),
            ),
        ] {
            assert_eq!(execute(&state, sql).unwrap(), expected, "{sql}");
        }

        // Refused before it runs, so nothing is applied behind the error.
        assert!(execute(&state, "INSERT INTO items VALUES (20, 'r') RETURNING id").is_err());
        assert_eq!(saved_ids(&state), [7, 8]);
        assert_eq!(
            query(&state, "INSERT INTO items VALUES (20, 'r') RETURNING id").unwrap(),
            json!([{ "id": 20 }])
        );
        assert_eq!(saved_ids(&state), [7, 8, 20]);
    }

    /// The gateway asks only for `database:read` before a query.
    #[test]
    fn a_query_that_writes_needs_the_write_grant() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        execute(&state, "INSERT INTO items VALUES (1, 'a')").unwrap();
        grant(&state, &["database:read"], None);
        let error = query(&state, "DELETE FROM items RETURNING id").unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED");
        assert_eq!(
            query(&state, "SELECT id FROM items").unwrap(),
            json!([{ "id": 1 }])
        );
    }

    /// N14
    #[test]
    fn table_exists_ignores_case_like_sqlite() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        for (name, expected) in [("items", true), ("ITEMS", true), ("item", false)] {
            assert_eq!(
                handle_db(&state, "demo", "tableExists", &json!({ "name": name })).unwrap(),
                json!(expected),
                "{name}"
            );
        }
    }

    /// N15: the second value used to replace the first without a word.
    #[test]
    fn a_repeated_column_name_is_an_error() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let error = query(&state, "SELECT 1 AS id, 2 AS name, 3 AS id").unwrap_err();
        assert_eq!(error.code, "INVALID_REQUEST");
        assert!(error.message.contains("\"id\"") && error.message.contains("alias"));
        assert_eq!(
            query(&state, "SELECT 1 AS a_id, 3 AS b_id").unwrap(),
            json!([{ "a_id": 1, "b_id": 3 }])
        );
    }

    fn assert_refused(error: &PluginApiError) {
        assert_eq!(error.code, "INVALID_REQUEST");
        assert!(
            error.message.contains("this plugin's own database"),
            "{}",
            error.message
        );
    }

    /// `ATTACH` counts as a read, so `database:read` alone used to open any
    /// SQLite file on the machine, Cognia's own included, for reading and
    /// writing.
    #[test]
    fn a_statement_cannot_open_another_database() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let host = tmp.path().join("host.db");
        Connection::open(&host)
            .unwrap()
            .execute_batch("CREATE TABLE secrets (value TEXT); INSERT INTO secrets VALUES ('key')")
            .unwrap();
        let host = host.to_str().unwrap();
        handle_db(&state, "demo", "beginTransaction", &json!({ "txId": "t" })).unwrap();

        for (sql, params) in [
            (format!("ATTACH DATABASE '{host}' AS host"), json!([])),
            (format!("attach \"{host}\" as host"), json!([])),
            (format!("ATTACH 'file:{host}?mode=ro' AS host"), json!([])),
            (format!("ATTACH '' || '{host}' AS host"), json!([])),
            ("ATTACH ? AS host".into(), json!([host])),
        ] {
            for op in ["query", "execute", "txQuery", "txExecute"] {
                let payload = json!({ "txId": "t", "sql": sql, "params": params });
                let error = handle_db(&state, "demo", op, &payload)
                    .expect_err(&format!("{op} accepted {sql}"));
                assert_refused(&error);
            }
        }

        let databases = "SELECT name FROM pragma_database_list WHERE name <> 'temp'";
        for op in ["query", "txQuery"] {
            let payload = json!({ "txId": "t", "sql": databases });
            assert_eq!(
                handle_db(&state, "demo", op, &payload).unwrap(),
                json!([{ "name": "main" }])
            );
        }
        // A refused statement leaves the transaction usable.
        let insert = json!({ "txId": "t", "sql": "INSERT INTO items (name) VALUES ('kept')" });
        handle_db(&state, "demo", "txExecute", &insert).unwrap();
        handle_db(&state, "demo", "commit", &json!({ "txId": "t" })).unwrap();
        assert_eq!(
            query(&state, "SELECT name FROM items").unwrap(),
            json!([{ "name": "kept" }])
        );
    }

    #[test]
    fn a_statement_cannot_write_a_copy_somewhere_else() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let copy = tmp.path().join("copy.db");
        for (sql, params) in [
            (format!("VACUUM INTO '{}'", copy.display()), json!([])),
            ("VACUUM main INTO ?".into(), json!([copy])),
        ] {
            let payload = json!({ "sql": sql, "params": params });
            let error = handle_db(&state, "demo", "execute", &payload)
                .expect_err(&format!("accepted {sql}"));
            assert_refused(&error);
            assert!(!copy.exists(), "{sql}");
        }
    }

    /// SQLite applies these while it compiles the statement, to a path or to
    /// the whole process.
    #[test]
    fn a_pragma_cannot_reach_outside_the_database() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        let elsewhere = tmp.path().display().to_string();
        for sql in [
            format!("PRAGMA temp_store_directory = '{elsewhere}'"),
            format!("pragma main.Temp_Store_Directory('{elsewhere}')"),
            format!("PRAGMA data_store_directory = '{elsewhere}'"),
            format!("PRAGMA lock_proxy_file = '{elsewhere}/lock'"),
            "PRAGMA hard_heap_limit = 1099511627776".into(),
            "PRAGMA soft_heap_limit = 1099511627776".into(),
        ] {
            assert_refused(&query(&state, &sql).expect_err(&format!("accepted {sql}")));
        }
        // SQLite's own refusal, off unless a host turns it on.
        assert!(query(&state, "SELECT load_extension('/tmp/x')").is_err());
    }

    #[test]
    fn a_plugin_still_maintains_its_own_database() {
        let tmp = TempDir::new().unwrap();
        let state = state_with_items(&tmp);
        execute(&state, "INSERT INTO items (name) VALUES ('kept')").unwrap();
        for sql in [
            "VACUUM",
            "ANALYZE",
            "REINDEX",
            "ATTACH ':memory:' AS scratch",
        ] {
            execute(&state, sql).unwrap_or_else(|error| panic!("{sql}: {}", error.message));
        }
        execute(&state, "CREATE TABLE scratch.seen (id INTEGER)").unwrap();
        execute(&state, "DETACH scratch").unwrap();
        query(&state, "PRAGMA user_version = 3").unwrap();
        assert_eq!(
            query(&state, "PRAGMA user_version").unwrap(),
            json!([{ "user_version": 3 }])
        );
        assert_eq!(
            query(&state, "SELECT name FROM items").unwrap(),
            json!([{ "name": "kept" }])
        );
    }

    /// P06
    #[test]
    fn a_result_is_bounded_in_bytes() {
        let conn = Connection::open_in_memory().unwrap();
        let sql = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n)
                   SELECT zeroblob(300) AS body, 'text' AS kind FROM n LIMIT ?";
        let run = |rows: i64| run_query(&conn, sql, &[SqlValue::Integer(rows)], 4096, || true);
        assert_eq!(run(9).unwrap().as_array().unwrap().len(), 9);
        // Unlimited rows: it stops while reading, not after collecting them.
        let error = run(-1).unwrap_err();
        assert_eq!(
            error.details,
            Some(json!({ "reason": "RESULT_TOO_LARGE", "maxBytes": 4096 }))
        );
    }

    #[test]
    fn an_endless_statement_is_stopped_and_frees_its_connection() {
        let conn = Connection::open_in_memory().unwrap();
        let sql = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n)
                   SELECT max(i) AS top FROM n";
        let error = within_statement_time(&conn, Duration::from_millis(50), || {
            run_query(&conn, sql, &[], usize::MAX, || true)
        })
        .unwrap_err();
        assert!(error.message.contains("was stopped"), "{}", error.message);
        assert_eq!(
            run_query(&conn, "SELECT 1 AS one", &[], 4096, || true).unwrap(),
            json!([{ "one": 1 }])
        );
    }

    #[test]
    fn statement_kinds_are_read_outside_strings_comments_and_parentheses() {
        for (sql, insert, ends) in [
            ("INSERT INTO t VALUES ('commit')", true, false),
            ("/* insert */ UPDATE t SET a = 1", false, false),
            (
                "WITH \"insert\" AS (SELECT 1) SELECT * FROM t",
                false,
                false,
            ),
            (
                "with a(x) as (values (1)), b as (select 2) insert into t select * from a",
                true,
                false,
            ),
            ("ROLLBACK", false, true),
            ("ROLLBACK TO a", false, false),
            ("ROLLBACK -- TO a", false, true),
            ("/*", false, false),
            ("--", false, false),
            ("'", false, false),
            ("été COMMIT", false, false),
            ("", false, false),
        ] {
            assert_eq!(is_insert(sql), insert, "{sql}");
            assert_eq!(ends_transaction(sql), ends, "{sql}");
        }
    }
}
