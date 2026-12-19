//! SQLite data_version is comparable only across reads on the same connection.
//! Keep no transaction open. Recheck file identity to detect a replaced import DB.
use rusqlite::Connection;
use std::path::Path;

#[cfg(windows)]
pub(super) type Identity = same_file::Handle;
#[cfg(unix)]
pub(super) type Identity = (u64, u64);

pub(super) fn identity(path: &Path) -> Option<Identity> {
    #[cfg(windows)]
    {
        same_file::Handle::from_path(path).ok()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = path.metadata().ok()?;
        Some((meta.dev(), meta.ino()))
    }
}

fn version(db: &Connection) -> Option<i64> {
    db.query_row("PRAGMA main.data_version", [], |r| r.get(0))
        .ok()
}

pub(super) struct Probe {
    file: Identity,
    version: i64,
    from: i64,
    to: i64,
    future: Option<i64>,
}

pub(super) struct Watch {
    pub db: Connection,
    pub probe: Probe,
    pub earliest: i64,
}

impl Probe {
    pub fn start(db: &Connection, file: Identity, from: i64, to: i64) -> Option<Self> {
        let version = version(db)?;
        let future = db
            .query_row(
                "SELECT MIN(started_at) FROM model_usage WHERE started_at >= ?1",
                [to],
                |r| r.get(0),
            )
            .ok()?;
        Some(Self {
            file,
            version,
            from,
            to,
            future,
        })
    }

    pub fn valid(&self, db: &Connection, path: &Path) -> bool {
        identity(path).as_ref() == Some(&self.file) && version(db) == Some(self.version)
    }
}

impl Watch {
    pub fn reusable(&self, path: &Path, from: i64, to: i64) -> bool {
        from >= self.probe.from
            && to >= self.probe.to
            && from <= self.earliest
            && self.probe.future.is_none_or(|ts| to <= ts)
            && self.probe.valid(&self.db, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn wal_updates_replacement_and_window_edges_invalidate() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("usage.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL;
            CREATE TABLE model_usage(started_at INTEGER, tokens INTEGER);
            INSERT INTO model_usage VALUES(12,1),(30,2);",
            )
            .unwrap();
        let db = Connection::open(&path).unwrap();
        let probe = Probe::start(&db, identity(&path).unwrap(), 10, 20).unwrap();
        let watch = Watch {
            db,
            probe,
            earliest: 12,
        };
        assert!(watch.reusable(&path, 12, 30));
        assert!(!watch.reusable(&path, 13, 30));
        assert!(!watch.reusable(&path, 12, 31));
        assert!(!watch.reusable(&path, 9, 20));
        assert!(!watch.reusable(&path, 10, 19));
        let other = tmp.path().join("replacement.db");
        Connection::open(&other).unwrap();
        assert!(!watch.reusable(&other, 10, 20));
        writer
            .execute("UPDATE model_usage SET tokens=3 WHERE started_at=12", [])
            .unwrap();
        assert!(!watch.reusable(&path, 10, 20));
    }

    #[test]
    fn compare_idle_probe_to_full_session_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("usage.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE model_usage(started_at INTEGER, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
            cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER,
            reasoning_tokens INTEGER, session_id TEXT);
            CREATE INDEX usage_time ON model_usage(started_at);
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<5000)
            INSERT INTO model_usage SELECT n,'m','p',1,2,0,0,3,0,'session-'||(n%50) FROM seq;",
        )
        .unwrap();
        let probe = Probe::start(&db, identity(&path).unwrap(), 0, 6000).unwrap();
        let watch = Watch {
            db,
            probe,
            earliest: 1,
        };
        let start = std::time::Instant::now();
        for _ in 0..5 {
            let rows =
                super::super::session_groups(&watch.db, "codex", 0, 6000, &mut HashMap::new())
                    .unwrap();
            assert_eq!(rows.len(), 50);
        }
        let scan = start.elapsed();
        let start = std::time::Instant::now();
        for _ in 0..5 {
            assert!(watch.reusable(&path, 1, 6001));
        }
        eprintln!(
            "5 x 5000 rows: scans {scan:?}, probes {:?}",
            start.elapsed()
        );
    }
}
