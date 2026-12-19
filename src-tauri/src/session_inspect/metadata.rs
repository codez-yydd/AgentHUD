//! Optional display metadata. Missing titles or limits must never hide usage.
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Default)]
pub(super) struct Info {
    pub title: Option<String>,
    pub project: Option<String>,
    pub limit: Option<i64>,
}

fn nonempty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn read_info(conn: &Connection, sql: &str, id: &str) -> Info {
    conn.prepare_cached(sql).and_then(|mut stmt| stmt.query_row([id], |row| {
        Ok(Info {
            title: nonempty(row.get_ref(0)?.as_str().ok()),
            project: nonempty(row.get_ref(1)?.as_str().ok()),
            limit: None,
        })
    }))
    .unwrap_or_default()
}

fn readonly(path: &Path) -> Option<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()
}

// Preserve the importer's historical dedupe keys. Older databases stored the
// whole wire path as the ID for sessions/<workspace>/<session>/agents/... .
fn kimi_dir<'a>(root: &'a Path, id: &'a str) -> Option<(&'a str, std::path::PathBuf)> {
    let path = Path::new(id);
    if !path
        .components()
        .all(|c| !matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    if path.has_root() {
        let rel = path.strip_prefix(root).ok()?;
        let parts: Vec<_> = rel.iter().collect();
        if parts.len() == 5 && parts[2] == "agents" && parts[4] == "wire.jsonl" {
            return Some((parts[1].to_str()?, root.join(parts[0]).join(parts[1])));
        }
    } else if !id.is_empty() && path.components().count() == 1 && id != "." {
        return Some((id, root.join(id)));
    }
    None
}

pub(super) fn kimi_info(id: &str) -> (String, Info) {
    let Ok(root) = crate::kimi::sessions_dir() else {
        return (id.into(), Info::default());
    };
    let Some((sid, dir)) = kimi_dir(&root, id) else {
        return (id.into(), Info::default());
    };
    let state = std::fs::read(dir.join("state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .unwrap_or_default();
    (
        sid.to_owned(),
        Info {
            title: nonempty(state["title"].as_str()),
            project: nonempty(state["cwd"].as_str()),
            limit: None,
        },
    )
}

fn dsh_info(v: &serde_json::Value) -> Info {
    Info {
        title: nonempty(v.pointer("/record/rows/title/val").and_then(|t| t.as_str())),
        project: nonempty(v.pointer("/record/identity/cwd").and_then(|t| t.as_str())),
        limit: v
            .pointer("/record/rows/contextPressure/val/contextWindow")
            .and_then(|n| n.as_i64())
            .filter(|n| *n > 0),
    }
}

fn minimax_limit(conn: &Connection, id: &str, model: &str) -> Option<i64> {
    conn.prepare_cached(
        "SELECT json_extract(data_json,'$.usage.context_window')
        FROM local_runtime_message_rows WHERE session_id=?1 AND role='assistant'
        AND json_valid(data_json) AND json_extract(data_json,'$.context_usage_telemetry.model')=?2
        ORDER BY id DESC LIMIT 1",
    )
    .and_then(|mut stmt| stmt.query_row([id, model], |r| r.get::<_, i64>(0)))
    .ok()
    .filter(|n| *n > 0)
}

#[derive(Default)]
pub(super) struct Metadata<'a> {
    db: Option<&'a Connection>,
    raw: Option<Connection>,
    opencode_table: Option<&'static str>,
    pub background: HashSet<String>,
    pub kimi: HashMap<String, Info>,
}

impl<'a> Metadata<'a> {
    pub fn load(conn: &'a Connection, source: &str, from: i64, to: i64) -> Self {
        let mut m = Self::default();
        match source {
            "opencode" => {
                m.raw = readonly(&crate::opencodego::db_path());
                m.opencode_table = m
                    .raw
                    .as_ref()
                    .and_then(crate::opencode::detect_shape)
                    .map(|shape| shape.session_table());
            }
            "claude" | "minimaxcode" | "zcode" => m.db = Some(conn),
            _ => {}
        }
        if source == "minimaxcode" {
            m.raw = readonly(&crate::minimaxcode::source_db_path());
        }
        if source == "zcode" {
            if let Some(conn) = &m.db {
                let sql = "SELECT 'zcode|' || id FROM model_usage
                    WHERE started_at >= ?1 AND started_at < ?2
                    AND query_source IN ('session_title','goal_summary_title')";
                if let Ok(mut stmt) = conn.prepare(sql) {
                    if let Ok(keys) = stmt.query_map([from, to], |r| r.get::<_, String>(0)) {
                        m.background.extend(keys.flatten());
                    }
                }
            }
        }
        m
    }

    pub fn info(&mut self, source: &str, id: &str, model: &str) -> Info {
        let session_sql = "SELECT title,directory FROM session WHERE id=?1";
        let result = match source {
            "kimi" => self.kimi.remove(id),
            "dsh" => crate::dsh::read_projection(id).map(|(v, _)| dsh_info(&v)),
            "claude" => self.db.as_ref().map(|c| {
                read_info(
                    c,
                    "SELECT title,NULL FROM session_titles WHERE session_id=?1",
                    id,
                )
            }),
            "zcode" => self.db.as_ref().map(|c| read_info(c, session_sql, id)),
            "opencode" => self.raw.as_ref().map(|c| {
                if self.opencode_table == Some("session_v2") {
                    let info =
                        read_info(c, "SELECT title,directory FROM session_v2 WHERE id=?1", id);
                    if info.title.is_some() || info.project.is_some() {
                        return info;
                    }
                }
                read_info(c, session_sql, id)
            }),
            "minimaxcode" => {
                let mut info = self
                    .db
                    .as_ref()
                    .map(|c| {
                        read_info(
                            c,
                            "SELECT title,directory FROM session_meta WHERE session_id=?1",
                            id,
                        )
                    })
                    .unwrap_or_default();
                if let Some(c) = &self.raw {
                    info.limit = minimax_limit(c, id, model);
                    let sql = "SELECT title,workspace_dir FROM local_runtime_sessions WHERE session_id=?1";
                    let live = read_info(c, sql, id);
                    info.title = live.title.or(info.title);
                }
                Some(info)
            }
            _ => None,
        };
        result.unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn kimi_workspace_and_legacy_paths() {
        let root = Path::new("/sessions");
        assert_eq!(
            kimi_dir(root, "/sessions/ws/s/agents/main/wire.jsonl"),
            Some(("s", root.join("ws/s")))
        );
        assert_eq!(kimi_dir(root, "s"), Some(("s", root.join("s"))));
        assert!(kimi_dir(root, "/sessions/../s/agents/main/wire.jsonl").is_none());
    }
    #[test]
    fn projection_and_minimax_windows() {
        let info = dsh_info(
            &serde_json::json!({"record":{"rows":{"title":{"val":"Example"},"contextPressure":{"val":{"contextWindow":1000000}}}}}),
        );
        assert_eq!(info.title.as_deref(), Some("Example"));
        assert_eq!(info.limit, Some(1000000));
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"CREATE TABLE local_runtime_message_rows(id INTEGER,session_id TEXT,role TEXT,data_json TEXT);
        INSERT INTO local_runtime_message_rows VALUES(1,'s','assistant','{"usage":{"context_window":512000},"context_usage_telemetry":{"model":"m"}}');"#).unwrap();
        assert_eq!(minimax_limit(&c, "s", "m"), Some(512000));
        assert_eq!(minimax_limit(&c, "s", "other"), None);
    }
}
