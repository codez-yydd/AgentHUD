use std::path::PathBuf;
pub(super) struct Fixture {
    pub(super) dir: PathBuf,
    pub(super) db: rusqlite::Connection,
}
impl Fixture {
    pub(super) fn new() -> Self {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE file_progress(path TEXT PRIMARY KEY)")
            .unwrap();
        Self { dir, db }
    }
    pub(super) fn index(&self, path: &str, header: &str) {
        let file = self.dir.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, header).unwrap();
        self.db
            .execute(
                "INSERT OR IGNORE INTO file_progress VALUES (?)",
                [file.to_str().unwrap()],
            )
            .unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
