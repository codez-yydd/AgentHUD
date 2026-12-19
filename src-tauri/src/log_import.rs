//! Shared JSONL discovery and transaction planning for Codex and Claude.
use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::path::{Path, PathBuf};

pub(crate) fn collect(dir: &Path, depth: u32, prefix: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        // Use the directory entry for ordinary files. Keep the original bounded
        // traversal for symlinks and filesystems lacking type information.
        let is_dir = match entry.file_type() {
            Ok(kind) if !kind.is_symlink() => kind.is_dir(),
            _ => entry.path().is_dir(),
        };
        if is_dir {
            if depth > 0 {
                collect(&entry.path(), depth - 1, prefix, out);
            }
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(prefix) && name.ends_with(".jsonl") {
            out.push(entry.path());
        }
    }
}

type Progress = (u64, u64);
pub(crate) type Job<'a> = (&'a Path, Option<Progress>);

/// Check the live file size, not a directory timestamp: old sessions may
/// continue to grow. A pending partial line must be reread even at equal size.
pub(crate) fn pending(
    path: &Path,
    known: Option<Progress>,
    cutoff: Option<i64>,
) -> Option<Job<'_>> {
    let Some((offset, size)) = known else {
        return Some((path, None));
    };
    let Ok(meta) = path.metadata() else {
        // Let the regular importer report errors or handle a newly available file.
        return Some((path, known));
    };
    if let Some(cutoff) = cutoff {
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
        if modified.is_some_and(|t| t.as_millis() as i64 >= cutoff) {
            return Some((path, None));
        }
    }
    if offset == size && size == meta.len() {
        return None;
    }
    Some((path, known))
}

/// Only start transactions for actual work. A file and its progress offset
/// commit together; a failed file must not roll back any other file.
pub(crate) fn run_import_files<'a>(
    conn: &mut Connection,
    jobs: impl Iterator<Item = Job<'a>>,
    behavior: TransactionBehavior,
    label: &str,
    import: impl Fn(&Transaction<'_>, &Path, Option<Progress>) -> Result<(), String>,
) -> Result<(), String> {
    for (path, known) in jobs {
        let tx = conn
            .transaction_with_behavior(behavior)
            .map_err(|e| format!("开启导入事务失败: {e}"))?;
        if let Err(e) = import(&tx, path, known) {
            eprintln!("{label} {} 失败（已回滚，下次重试）: {e}", path.display());
            continue;
        }
        if let Err(e) = tx.commit() {
            eprintln!("{label} 提交事务失败（{}，下次重试）: {e}", path.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_respects_depth_and_source_names() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        for name in [
            "rollout-root.jsonl",
            "other.jsonl",
            "a/rollout-one.jsonl",
            "a/b/rollout-two.jsonl",
            "a/log.jsonl.zst",
        ] {
            std::fs::write(root.join(name), "").unwrap();
        }
        let mut files = Vec::new();
        collect(root, 1, "rollout-", &mut files);
        files.sort();
        assert_eq!(
            files,
            [
                root.join("a/rollout-one.jsonl"),
                root.join("rollout-root.jsonl")
            ]
        );
        files.clear();
        collect(root, 2, "", &mut files);
        assert_eq!(files.len(), 4);
    }

    #[test]
    fn unfinished_append_truncate_and_backfill_are_not_skipped() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let path = tmp.path();
        std::fs::write(path, "1234").unwrap();
        assert_eq!(pending(path, None, None), Some((path, None)));
        assert_eq!(pending(path, Some((4, 4)), None), None);
        assert_eq!(pending(path, Some((4, 4)), Some(0)), Some((path, None)));
        assert_eq!(pending(path, Some((4, 4)), Some(i64::MAX)), None);
        for known in [(2, 4), (3, 3), (6, 6)] {
            assert_eq!(pending(path, Some(known), None), Some((path, Some(known))));
        }
    }

    #[test]
    fn transactions_are_isolated_and_unchanged_logs_do_not_need_writer_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("usage.db");
        let mut db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE imported(name TEXT)")
            .unwrap();
        let files = [Path::new("a"), Path::new("fail"), Path::new("b")];
        let jobs = files.iter().map(|p| (*p, None));
        run_import_files(
            &mut db,
            jobs,
            TransactionBehavior::Immediate,
            "test",
            |tx, p, _| {
                tx.execute("INSERT INTO imported VALUES (?1)", [p.to_str().unwrap()])
                    .unwrap();
                if p == Path::new("fail") {
                    return Err("test rollback".into());
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            db.query_row("SELECT group_concat(name) FROM imported", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "a,b"
        );
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        db.busy_timeout(std::time::Duration::ZERO).unwrap();
        let log = tmp.path().join("idle.jsonl");
        std::fs::write(&log, "1234").unwrap();
        let idle = (0..1000).filter_map(|_| pending(&log, Some((4, 4)), None));
        run_import_files(
            &mut db,
            idle,
            TransactionBehavior::Immediate,
            "test",
            |_, _, _| panic!("idle file"),
        )
        .unwrap();
    }
}
