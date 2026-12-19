//! Shared JSONL discovery and transaction planning for Codex and Claude.
use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

const MAX_AGE: Duration = Duration::from_secs(60);
const MAX_DIRS: usize = 2048;
const MAX_FILES: usize = 16_384;

#[derive(Default)]
pub(crate) struct Discovery {
    dirs: Vec<(PathBuf, SystemTime)>,
    files: Vec<PathBuf>,
    scanned: Option<Instant>,
    hot: Vec<usize>,
    unique: Vec<bool>,
}

fn modified(dir: &Path) -> Option<SystemTime> {
    let meta = dir.metadata().ok()?;
    if !meta.is_dir() {
        return None;
    }
    meta.modified().ok()
}

pub(crate) type DirectoryCache = std::sync::Mutex<Option<Discovery>>;

impl Discovery {
    pub(crate) fn take(slot: &DirectoryCache) -> Self {
        slot.lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .unwrap_or_default()
    }

    pub(crate) fn save(self, slot: &DirectoryCache) {
        if self.scanned.is_some() {
            *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(self);
        }
    }

    // Each importer owns a separate instance with a fixed depth and prefix.
    // Check every nested directory: a new child need not touch the root mtime.
    pub(crate) fn refresh(
        &mut self,
        root: &Path,
        depth: u32,
        prefix: &str,
        force: bool,
        session_id: fn(&Path) -> String,
    ) {
        if !force
            && self.scanned.is_some_and(|at| at.elapsed() < MAX_AGE)
            && self.dirs.first().is_some_and(|(path, _)| path == root)
            && self
                .dirs
                .iter()
                .all(|(path, stamp)| modified(path) == Some(*stamp))
        {
            return;
        }
        let mut next = Self::default();
        let started = Instant::now();
        let complete = walk(root, depth, prefix, &mut next.files, &mut |dir| {
            if next.dirs.len() >= MAX_DIRS {
                return false;
            }
            let Some(stamp) = modified(dir) else {
                return false;
            };
            next.dirs.push((dir.to_owned(), stamp));
            true
        });
        next.files.sort();
        if complete
            && next.files.len() <= MAX_FILES
            && next
                .files
                .iter()
                .map(|p| p.as_os_str().len())
                .sum::<usize>()
                <= 4 * 1024 * 1024
        {
            next.scanned = Some(started);
            // Two files with the same session key must retain their sorted write order.
            let mut seen = std::collections::HashMap::new();
            next.unique = vec![true; next.files.len()];
            for (i, file) in next.files.iter().enumerate() {
                if let Some(previous) = seen.insert(session_id(file), i) {
                    next.unique[previous] = false;
                    next.unique[i] = false;
                }
            }
            if !force && self.dirs.first().is_some_and(|(path, _)| path == root) {
                for &i in &self.hot {
                    if let Ok(j) = next.files.binary_search(&self.files[i]) {
                        if next.unique[j] {
                            next.hot.push(j);
                        }
                    }
                }
            }
        }
        *self = next;
    }

    pub(crate) fn files(&self) -> &[PathBuf] {
        &self.files
    }

    // Visit recently changed paths first, then all remaining files exactly once.
    // The caller still checks the live size, including files in old directories.
    pub(crate) fn jobs<'a>(
        &'a mut self,
        mut plan: impl FnMut(&'a Path) -> Option<Job<'a>> + 'a,
    ) -> impl Iterator<Item = Job<'a>> + 'a {
        let files = &self.files;
        let unique = &self.unique;
        let mut prior = std::mem::take(&mut self.hot);
        prior.sort_unstable();
        let mut seen = vec![false; files.len()];
        for &i in &prior {
            seen[i] = true;
        }
        let hot = &mut self.hot;
        prior
            .into_iter()
            .chain((0..files.len()).filter(move |&i| !seen[i]))
            .filter_map(move |i| {
                let job = plan(&files[i])?;
                if unique.get(i) == Some(&true) {
                    hot.push(i);
                }
                Some(job)
            })
    }
}

pub(crate) fn collect(dir: &Path, depth: u32, prefix: &str, out: &mut Vec<PathBuf>) {
    walk(dir, depth, prefix, out, &mut |_| true);
}

fn walk(
    dir: &Path,
    depth: u32,
    prefix: &str,
    out: &mut Vec<PathBuf>,
    record: &mut impl FnMut(&Path) -> bool,
) -> bool {
    let mut complete = record(dir);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for result in entries {
        let Ok(entry) = result else {
            complete = false;
            continue;
        };
        // Use the directory entry for ordinary files. Keep the original bounded
        // traversal for symlinks and filesystems lacking type information.
        let is_dir = match entry.file_type() {
            Ok(kind) if !kind.is_symlink() => kind.is_dir(),
            _ => {
                complete = false;
                entry.path().is_dir()
            }
        };
        if is_dir {
            if depth > 0 {
                complete &= walk(&entry.path(), depth - 1, prefix, out, record);
            }
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(prefix) && name.ends_with(".jsonl") {
            out.push(entry.path());
        }
    }
    complete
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

    fn stem(path: &Path) -> String {
        path.file_stem().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn cached_discovery_invalidates_nested_changes_expiry_force_and_root_switch() {
        let first = tempfile::tempdir().unwrap();
        let nested = first.path().join("a/b");
        std::fs::create_dir_all(&nested).unwrap();
        let mut scan = Discovery::default();
        scan.refresh(first.path(), 3, "", false, stem);
        let original = scan.scanned.unwrap();
        scan.refresh(first.path(), 3, "", false, stem);
        assert_eq!(scan.scanned, Some(original));
        std::fs::write(nested.join("x.jsonl"), "{}").unwrap();
        // Simulate a changed stamp even on filesystems with coarse mtime.
        scan.dirs.last_mut().unwrap().1 = SystemTime::UNIX_EPOCH;
        scan.refresh(first.path(), 3, "", false, stem);
        assert_eq!(scan.files(), [nested.join("x.jsonl")]);
        scan.scanned = Instant::now().checked_sub(MAX_AGE);
        scan.refresh(first.path(), 3, "", false, stem);
        assert!(scan.scanned.unwrap().elapsed() < MAX_AGE);
        scan.files.clear();
        scan.refresh(first.path(), 3, "", true, stem);
        assert_eq!(scan.files().len(), 1);
        let second = tempfile::tempdir().unwrap();
        scan.refresh(second.path(), 3, "", false, stem);
        assert!(scan.files().is_empty());
        scan.refresh(&second.path().join("absent"), 3, "", false, stem);
        assert!(scan.scanned.is_none());
    }

    #[test]
    fn active_first_still_checks_cold_appends_and_preserves_duplicates() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join("b")).unwrap();
        for name in ["a.jsonl", "b/a.jsonl", "c.jsonl", "z.jsonl"] {
            std::fs::write(root.join(name), "{}").unwrap();
        }
        let mut scan = Discovery::default();
        scan.refresh(root, 3, "", false, stem);
        let known = |p: &Path| {
            if p == root.join("a.jsonl") || p == root.join("c.jsonl") {
                Some((2, 2))
            } else {
                None
            }
        };
        assert_eq!(scan.jobs(|p| pending(p, known(p), None)).count(), 2);
        std::fs::write(root.join("c.jsonl"), "{}\n").unwrap();
        let mut order = Vec::new();
        let count = scan
            .jobs(|p| {
                order.push(p.strip_prefix(root).unwrap().to_owned());
                pending(p, known(p), None)
            })
            .count();
        assert_eq!(count, 3);
        assert_eq!(
            order,
            ["z.jsonl", "a.jsonl", "b/a.jsonl", "c.jsonl"].map(PathBuf::from)
        );
        assert_eq!(scan.jobs(|p| pending(p, None, None)).count(), 4);
    }

    #[test]
    fn compare_discovery_with_unchanged_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for i in 0..20 {
            let dir = root.join(i.to_string());
            std::fs::create_dir(&dir).unwrap();
            for j in 0..50 {
                std::fs::write(dir.join(format!("{i}-{j}.jsonl")), "{}").unwrap();
            }
        }
        let mut scan = Discovery::default();
        scan.refresh(root, 3, "", false, stem);
        let start = Instant::now();
        for _ in 0..5 {
            let mut files = Vec::new();
            collect(root, 3, "", &mut files);
            files.sort();
            assert_eq!(files.len(), 1000);
        }
        let full = start.elapsed();
        let start = Instant::now();
        for _ in 0..5 {
            scan.refresh(root, 3, "", false, stem);
            assert_eq!(scan.files().len(), 1000);
        }
        eprintln!(
            "5 x 1000 discovery: full {full:?}, cached {:?}",
            start.elapsed()
        );
    }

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
