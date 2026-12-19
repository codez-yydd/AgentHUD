//! Only overlap the collection work. Each caller applies its own known versions.
use super::{collect_live_sessions, SessionFeed};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use tokio::sync::OnceCell;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct Scope {
    pub hours: i64,
    pub tasks: bool,
    pub today: bool,
    pub points: bool,
}

type ResultFeed = Result<Arc<SessionFeed>, String>;
type Flight = OnceCell<ResultFeed>;
static PENDING: LazyLock<Mutex<HashMap<Scope, Weak<Flight>>>> = LazyLock::new(Mutex::default);

fn join(scope: Scope) -> Arc<Flight> {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    pending.retain(|_, weak| weak.strong_count() > 0);
    if let Some(cell) = pending.get(&scope).and_then(Weak::upgrade) {
        if cell.get().is_none() {
            return cell;
        }
    }
    let cell = Arc::new(Flight::new());
    pending.insert(scope, Arc::downgrade(&cell));
    cell
}

pub(super) async fn load(scope: Scope) -> ResultFeed {
    let cell = join(scope);
    cell.get_or_init(|| async move {
        tauri::async_runtime::spawn_blocking(move || {
            collect_live_sessions(Some(scope.hours), scope.tasks, scope.today, scope.points)
                .map(Arc::new)
        })
        .await
        .map_err(|e| format!("实时会话任务失败: {e}"))?
    })
    .await
    .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_inflight_matching_views_share_work() {
        let scope = Scope {
            hours: 6,
            today: false,
            tasks: false,
            points: false,
        };
        let first = join(scope);
        let second = join(scope);
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!Arc::ptr_eq(
            &first,
            &join(Scope {
                tasks: true,
                ..scope
            })
        ));
        assert!(!Arc::ptr_eq(&first, &join(Scope { hours: 1, ..scope })));
        first.set(Err("temporary".into())).unwrap();
        assert!(second.get().unwrap().is_err());
        assert!(join(scope).get().is_none());
    }
}
