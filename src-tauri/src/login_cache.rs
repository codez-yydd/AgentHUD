//! Isolate short-lived usage responses by credential. Bind only a random,
//! per-login marker to history. Never persist or serialize the credential key.
use sha2::{Digest, Sha256};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

pub(crate) type Key = [u8; 32];

pub(crate) fn digest(fields: &[&str]) -> Key {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hash.finalize().into()
}

pub(crate) trait Login {
    type Limits: Clone;
    type Error: Clone;
    fn key(&self) -> Key;
    fn changed() -> Self::Error;
    fn rejected(error: &Self::Error) -> bool;
    fn plan(&self, limits: &Self::Limits) -> Option<String>;
    fn bind(&self, limits: &mut Self::Limits, period: String);
    fn verified_period(&self, _limits: &Self::Limits) -> Option<String> {
        None
    }
}

struct Entry<V, E> {
    key: Key,
    at: Instant,
    value: Result<Option<V>, E>,
}

struct Period {
    login: Key,
    plan: Option<String>,
    id: String,
}

struct State<V, E> {
    period: Option<Period>,
    cached: Option<Entry<V, E>>,
    in_flight: Option<(Key, u64)>,
    next: u64,
}

pub(crate) struct LiveCache<L: Login> {
    state: Mutex<State<L::Limits, L::Error>>,
    wake: Condvar,
}

impl<L: Login> Default for LiveCache<L> {
    fn default() -> Self {
        Self {
            state: Mutex::new(State {
                period: None,
                cached: None,
                in_flight: None,
                next: 0,
            }),
            wake: Condvar::new(),
        }
    }
}

impl<L: Login> LiveCache<L> {
    #[cfg(test)]
    pub(crate) fn expire(&self) {
        self.state.lock().unwrap().cached = None;
    }

    pub(crate) fn invalidate_period(&self, period: &str) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.period.as_ref().is_some_and(|p| p.id == period) {
            state.period = None;
            state.cached = None;
            state.in_flight = None;
            self.wake.notify_all();
        }
    }

    /// Read ownership and verification together. An outage can preserve the
    /// period used by history without authorizing a live forecast.
    pub(crate) fn period_state_for(&self, key: Key) -> Option<(String, bool)> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let period = state.period.as_ref().filter(|p| p.login == key)?;
        let verified = state
            .cached
            .as_ref()
            .is_some_and(|reading| reading.key == key && matches!(&reading.value, Ok(Some(_))));
        Some((period.id.clone(), verified))
    }

    pub(crate) fn successful_period_for(&self, key: Key) -> Option<String> {
        self.period_state_for(key)
            .and_then(|(id, verified)| verified.then_some(id))
    }

    pub(crate) fn period_for(&self, key: Key) -> Option<String> {
        self.period_state_for(key).map(|(id, _)| id)
    }

    pub(crate) fn period(&self) -> Option<String> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.period.as_ref().map(|p| p.id.clone())
    }

    /// History and focus checks must notice account changes before the next
    /// request. Never retire a newer login that completed during local I/O.
    pub(crate) fn checked_period(&self, read: impl FnOnce() -> Result<L, L::Error>) -> Option<String> {
        self.checked_period_key(|| read().ok().map(|login| login.key()))
    }

    // Saved logins can verify ownership without decrypting a vault again.
    pub(crate) fn checked_period_key(&self, read: impl FnOnce() -> Option<Key>) -> Option<String> {
        let previous = self.period()?;
        if let Some(key) = read() {
            if let Some(period) = self.period_for(key) {
                return Some(period);
            }
        }
        self.invalidate_period(&previous);
        None
    }

    pub(crate) fn get(
        &self,
        load: impl Fn() -> Result<L, L::Error>,
        fetch: impl Fn(&L) -> Result<Option<L::Limits>, L::Error>,
    ) -> Result<(Option<L::Limits>, bool), L::Error> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let login = load();
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let auth = login.map_err(|error| {
                state.period = None;
                state.cached = None;
                state.in_flight = None;
                self.wake.notify_all();
                error
            })?;
            let id = auth.key();
            if state.period.as_ref().is_some_and(|p| p.login != id) {
                state.period = None;
            }
            if let Some(entry) = &state.cached {
                let ttl = if entry.value.is_ok() { 60 } else { 15 };
                if entry.key == id && entry.at.elapsed() < Duration::from_secs(ttl) {
                    return entry.value.clone().map(|v| (v, false));
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            // After a timeout the replacement gets a new ticket. A hung
            // caller cannot leave this login permanently blocked.
            if !remaining.is_zero() && state.in_flight.is_some_and(|(active, _)| active == id) {
                let waited = self
                    .wake
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                drop(waited);
                // The active login may have changed while this caller waited.
                continue;
            }
            state.cached = None;
            state.next = state.next.wrapping_add(1);
            let ticket = (id, state.next);
            state.in_flight = Some(ticket);
            drop(state);

            let mut value = fetch(&auth);
            // Check again even for a rejected token. A late response cannot
            // replace the new login's cached success or its in-flight request.
            let current = load();
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let owns_request = state.in_flight == Some(ticket);
            if owns_request {
                state.in_flight = None;
            }
            self.wake.notify_all();
            if owns_request && current.as_ref().map(Login::key).ok() != Some(id) {
                state.period = None;
            }
            let current = current?;
            if !owns_request || current.key() != id {
                return Err(L::changed());
            }
            match &mut value {
                Ok(Some(limits)) => {
                    let plan = current.plan(limits);
                    let verified = current.verified_period(limits);
                    if state.period.as_ref().is_none_or(|p| {
                        p.login != id
                            || p.plan != plan
                            || verified.as_ref().is_some_and(|id| id != &p.id)
                    }) {
                        state.period = Some(Period {
                            login: id,
                            plan,
                            id: verified.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                        });
                    }
                    if let Some(period) = &state.period {
                        current.bind(limits, period.id.clone());
                    }
                }
                Ok(None) => state.period = None,
                Err(error) if L::rejected(error) => state.period = None,
                Err(_) => {}
            }
            state.cached = Some(Entry {
                key: id,
                at: Instant::now(),
                value: value.clone(),
            });
            return value.map(|limits| (limits, true));
        }
    }
}
