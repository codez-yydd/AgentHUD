//! In-memory live speed exchange. Only local_snapshot() may feed the wire.
use super::{SpeedHudConfig, SpeedHudModel, SpeedHudPerformance, SpeedHudSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

// An optional decomposition of the existing model totals. Keep only opaque
// identities and the contribution inside this snapshot's time window.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct Part {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    receipt: Option<String>,
    pub(super) tps: f64,
    estimated: bool,
    pub(super) cost: Option<f64>,
}

impl Part {
    pub(super) fn new(sample: &super::LiveSample, tps: f64) -> Self {
        use super::activity::digest;
        let session = &sample.session_key;
        let valid = session
            .split_once(':')
            .is_some_and(|(_, s)| !s.trim().is_empty());
        let id = (valid && !sample.request_id.trim().is_empty())
            .then(|| digest("rate", session, &sample.request_id))
            .or_else(|| {
                // A legacy completed event can have no response id. A start
                // alone cannot distinguish two completions from that point.
                sample
                    .origin_ms
                    .filter(|t| valid && *t > 0 && !sample.provisional)
                    .map(|start| {
                        digest(
                            "completion",
                            session,
                            &format!(
                                "{start}:{}:{}:{}",
                                sample.end_ms,
                                sample.tokens.to_bits(),
                                sample.model_id.to_ascii_lowercase()
                            ),
                        )
                    })
            });
        // A tail can start producing estimates before the log provides a
        // response id. Use only its original event time, never the window edge.
        let origin = sample.origin_ms.filter(|t| valid && *t > 0).map(|t| {
            digest(
                "origin",
                session,
                &format!("{t}:{}", sample.model_id.to_ascii_lowercase()),
            )
        });
        Self {
            id,
            origin,
            receipt: sample.receipt(),
            tps,
            estimated: sample.provisional,
            cost: None,
        }
    }
}

// Only selected, fresh devices enter this pass. Group fragments of one
// request within a device (e.g. partial output plus a pending tail). Select
// one whole observation across devices, keeping speed and cost together.
fn deduplicate(inputs: &mut [(&str, Frame)]) {
    if inputs.len() < 2 {
        return;
    }
    // A matching receipt only bridges a native response and a database
    // sequence. Never collapse two distinct response ids or two sequences.
    let mut receipts = BTreeMap::<&str, (HashSet<&str>, HashSet<&str>)>::new();
    for p in inputs
        .iter()
        .flat_map(|(_, f)| &f.models)
        .flat_map(|m| &m.parts)
    {
        if let (Some(key), Some(id)) = (&p.receipt, p.id.as_ref().or(p.origin.as_ref())) {
            let (raw, db) = receipts.entry(key).or_default();
            if p.origin.is_some() {
                raw.insert(id);
            } else {
                db.insert(id);
            }
        }
    }
    let mut bridges = BTreeMap::new();
    for (raw, db) in receipts.into_values() {
        if raw.len() == 1 && db.len() == 1 {
            bridges.insert(
                db.into_iter().next().unwrap().to_owned(),
                raw.into_iter().next().unwrap().to_owned(),
            );
        }
    }
    let mut aliases = BTreeMap::<String, Option<String>>::new();
    for (_, frame) in inputs.iter() {
        for p in frame.models.iter().flat_map(|m| &m.parts) {
            if let (Some(start), Some(id)) = (&p.origin, &p.id) {
                let alias = aliases
                    .entry(start.clone())
                    .or_insert_with(|| Some(id.clone()));
                if alias.as_ref() != Some(id) {
                    *alias = None;
                }
            }
        }
    }
    let identity = |p: &Part| {
        p.id.as_ref()
            .map(|id| bridges.get(id).unwrap_or(id).clone())
            .or_else(|| {
                let start = p.origin.as_ref()?;
                // Different definitive ids at the same start always stay separate.
                aliases
                    .get(start)
                    .cloned()
                    .unwrap_or_else(|| Some(start.clone()))
            })
    };
    let mut winners = BTreeMap::new();
    for (device, frame) in inputs.iter() {
        for p in frame.models.iter().flat_map(|m| &m.parts) {
            let Some(key) = identity(p) else { continue };
            // Stable across viewers and peer order. Actual observations
            // outrank estimates, then prefer an available price.
            let rank = (p.estimated, p.cost.is_none(), *device);
            let winner = winners.entry(key).or_insert(rank);
            *winner = (*winner).min(rank);
        }
    }
    for (device, frame) in inputs.iter_mut() {
        let mut changed = false;
        let mut removed = 0.;
        let mut remaining = Some(0.);
        let mut complete = true;
        for m in &mut frame.models {
            if m.parts.is_empty() {
                complete = false;
                continue;
            }
            let mut measured = 0.;
            let mut estimated = 0.;
            for p in &m.parts {
                if identity(p)
                    .and_then(|k| winners.get(&k))
                    .is_some_and(|rank| rank.2 != *device)
                {
                    changed = true;
                    removed += p.cost.unwrap_or_default();
                    continue;
                }
                if p.estimated {
                    estimated += p.tps;
                } else {
                    measured += p.tps;
                }
                remaining = remaining.zip(p.cost).map(|(a, b)| a + b);
            }
            m.measured = measured;
            m.estimated = estimated;
        }
        if changed {
            frame.cost = if complete {
                remaining
            } else {
                frame.cost.map(|v| (v - removed).max(0.))
            };
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rate {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    parts: Vec<Part>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    stream_indices: Vec<usize>,
    source: String,
    model_id: String,
    measured: f64,
    estimated: f64,
    streams: usize,
    sessions: usize,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    session_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    stream_keys: Vec<String>,
    models: Vec<Rate>,
    sessions: usize,
    streams: usize,
    samples: usize,
    latency_sum: f64,
    latency_min: Option<f64>,
    cost: Option<f64>,
}

impl Frame {
    fn local(snapshot: &SpeedHudSnapshot) -> Self {
        let mut groups = BTreeMap::new();
        for m in &snapshot.models {
            let row = groups
                .entry((&m.source, &m.model_id))
                .or_insert_with(|| Rate {
                    source: m.source.clone(),
                    model_id: m.model_id.clone(),
                    ..Default::default()
                });
            row.parts.extend(m.parts.iter().cloned());
            row.measured += m.measured_tps;
            row.estimated += m.estimated_tps;
            row.streams += m.streams;
            row.sessions += m.sessions;
        }
        // Refer to positions in the sorted digest list, without duplicating
        // identifiers or sending an account/provider field.
        for (id, keys) in &snapshot.activity.model_streams {
            if let Some(rate) = groups.get_mut(&(&id.0, &id.1)) {
                rate.stream_indices = keys
                    .iter()
                    .filter_map(|k| snapshot.activity.streams.binary_search(k).ok())
                    .filter(|&i| i < 512)
                    .collect();
                rate.stream_indices.sort_unstable();
            }
        }
        let p = &snapshot.performance;
        Self {
            // Keep the wire payload bounded. Counts retain the overflow and
            // allow v1 peers that only exchange totals to participate.
            session_keys: snapshot
                .activity
                .sessions
                .iter()
                .take(512)
                .cloned()
                .collect(),
            stream_keys: snapshot
                .activity
                .streams
                .iter()
                .take(512)
                .cloned()
                .collect(),
            models: groups.into_values().collect(),
            sessions: snapshot.active_sessions,
            streams: snapshot.active_streams,
            samples: p.ttft_samples,
            latency_sum: p.ttft_avg_ms.unwrap_or_default() * p.ttft_samples as f64,
            latency_min: p.ttft_min_ms,
            cost: snapshot.output_usd_per_sec,
        }
    }

    fn tps(&self) -> f64 {
        self.models.iter().map(|m| m.measured + m.estimated).sum()
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Peer {
    id: String,
    name: String,
    ttl_ms: u64,
    frame: Frame,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    version: u8,
    device_id: String,
    websocket: bool,
    peers: Vec<Peer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Device {
    id: String,
    name: String,
    local: bool,
    tps: f64,
    estimated: bool,
    included: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Network {
    status: String,
    devices: Vec<Device>,
}

#[derive(Clone, PartialEq)]
struct Identity {
    base: String,
    id: String,
    token: String,
    name: String,
}

fn identity() -> Option<Identity> {
    let cfg = crate::sync::load_sync_config().ok()?;
    if !cfg.enabled
        || cfg.device_id.trim().is_empty()
        || cfg.device_token.is_empty()
        || cfg.server_url.is_empty()
    {
        return None;
    }
    Some(Identity {
        base: cfg.server_url.trim_end_matches('/').into(),
        id: cfg.device_id,
        token: cfg.device_token,
        name: cfg.device_name,
    })
}

struct Cache {
    owner: Identity,
    received: Instant,
    peers: Vec<Peer>,
    status: &'static str,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

fn cache(owner: &Identity, status: &'static str, peers: Vec<Peer>, received: Instant) {
    *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Cache {
        owner: owner.clone(),
        received,
        peers,
        status,
    });
}

fn combine(
    s: &mut SpeedHudSnapshot,
    cfg: &SpeedHudConfig,
    owner: &Identity,
    peers: &[Peer],
    elapsed: u64,
    status: &str,
) {
    let mut seen = HashSet::new();
    let mut network = Network {
        status: status.into(),
        devices: Vec::new(),
    };
    let mut rows = BTreeMap::<(String, String), SpeedHudModel>::new();
    let mut perf = SpeedHudPerformance::default();
    let mut latency = 0.;
    let mut streams = 0;
    let mut sessions_seen = HashSet::new();
    let mut streams_seen = HashSet::new();
    let mut model_streams_seen = HashSet::new();
    let unique = |seen: &mut HashSet<String>, keys: &[String], count: usize| {
        let known = keys.len().min(count);
        count - known
            + keys
                .iter()
                .take(known)
                .filter(|k| seen.insert((*k).clone()))
                .count()
    };
    let mut cost = Some(0.);
    let local = Frame::local(s);
    let fallback = !matches!(status, "http" | "ws");
    let included = |id: &str| {
        if fallback || cfg.speed_scope == "local" {
            id == owner.id
        } else {
            cfg.speed_scope == "all" || cfg.speed_devices.iter().any(|d| d == id)
        }
    };
    let mut frames = vec![(owner.id.as_str(), owner.name.as_str(), true, &local)];
    seen.insert(owner.id.as_str());
    if !fallback {
        for peer in peers {
            if elapsed < peer.ttl_ms.min(15000) && !peer.id.is_empty() && seen.insert(&peer.id) {
                frames.push((peer.id.as_str(), peer.name.as_str(), false, &peer.frame));
            }
        }
    }
    let mut selected: Vec<_> = frames
        .iter()
        .filter(|(id, ..)| included(id))
        .map(|(id, _, _, frame)| (*id, (*frame).clone()))
        .collect();
    deduplicate(&mut selected);
    let mut add = |id: &str, name: &str, own: bool, frame: &Frame| {
        let included = included(id);
        network.devices.push(Device {
            id: id.into(),
            name: name.into(),
            local: own,
            tps: frame.tps(),
            estimated: frame.models.iter().any(|m| m.estimated > 0.),
            included,
        });
        if !included {
            return;
        }
        perf.active_sessions += unique(&mut sessions_seen, &frame.session_keys, frame.sessions);
        streams += unique(&mut streams_seen, &frame.stream_keys, frame.streams);
        perf.ttft_samples += frame.samples;
        latency += frame.latency_sum;
        if let Some(v) = frame.latency_min {
            perf.ttft_min_ms = Some(perf.ttft_min_ms.map_or(v, |min| v.min(min)));
        }
        if frame.tps() > 0. {
            cost = cost.zip(frame.cost).map(|(a, b)| a + b);
        }
        for m in &frame.models {
            let key = (
                m.source.to_ascii_lowercase(),
                m.model_id.to_ascii_lowercase(),
            );
            let row = rows.entry(key).or_insert_with(|| SpeedHudModel {
                parts: vec![],
                source: m.source.clone(),
                model_id: m.model_id.clone(),
                provider: String::new(),
                tps: 0.,
                measured_tps: 0.,
                estimated_tps: 0.,
                estimated: false,
                streams: 0,
                sessions: 0,
                last_end_ms: s.ts,
                ttft_ms: None,
                generation: false,
            });
            row.measured_tps += m.measured;
            row.estimated_tps += m.estimated;
            row.estimated = row.estimated_tps > 0.;
            row.tps = row.measured_tps + row.estimated_tps;
            let repeated = m
                .stream_indices
                .iter()
                .filter_map(|&i| frame.stream_keys.get(i))
                .filter(|key| !model_streams_seen.insert((*key).clone()))
                .count();
            row.streams += m.streams.saturating_sub(repeated);
            row.sessions += m.sessions;
        }
    };
    let mut adjusted = selected.iter();
    for (id, name, own, raw) in frames {
        let frame = if included(id) {
            &adjusted.next().unwrap().1
        } else {
            raw
        };
        add(id, name, own, frame);
    }
    network.devices.sort_by(|a, b| {
        b.local
            .cmp(&a.local)
            .then(a.name.cmp(&b.name))
            .then(a.id.cmp(&b.id))
    });
    // Preserve the original provider metadata when no remote is selected.
    let local_only = network.devices.iter().any(|d| d.local && d.included)
        && !network.devices.iter().any(|d| !d.local && d.included);
    s.network = Some(network);
    if fallback || local_only {
        return;
    }
    s.models = rows.into_values().filter(|m| m.tps > 0.).collect();
    s.models.sort_by(|a, b| b.tps.total_cmp(&a.tps));
    perf.peak_model_tps = s.models.first().map(|m| m.tps);
    perf.ttft_avg_ms = (perf.ttft_samples > 0).then(|| latency / perf.ttft_samples as f64);
    perf.active_requests = streams;
    s.active_streams = streams;
    s.active_sessions = perf.active_sessions;
    s.total_tps = s.models.iter().map(|m| m.tps).sum();
    s.estimated = s.models.iter().any(|m| m.estimated);
    s.output_usd_per_sec = cost.filter(|_| !s.models.is_empty());
    s.performance = perf;
}

pub(super) fn display(mut local: SpeedHudSnapshot) -> SpeedHudSnapshot {
    if !ENABLED.load(std::sync::atomic::Ordering::Acquire) {
        return local;
    }
    let cfg = super::load_speed_hud_config();
    if !cfg.live_sync {
        return local;
    }
    let Some(owner) = identity() else {
        local.network = Some(Network {
            status: "disabled".into(),
            devices: vec![],
        });
        return local;
    };
    let state = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(c) = state.as_ref().filter(|c| c.owner == owner) {
        let age = c.received.elapsed().as_millis() as u64;
        let status = if age > 3500 && matches!(c.status, "ws" | "http") {
            "offline"
        } else {
            c.status
        };
        combine(&mut local, &cfg, &owner, &c.peers, age, status);
    } else {
        combine(&mut local, &cfg, &owner, &[], 0, "connecting");
    }
    local
}
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(owner: &Identity) -> Option<Socket> {
    let url = format!("{}/live/speed/ws", owner.base.replacen("http", "ws", 1));
    let mut req = url.into_client_request().ok()?;
    req.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", owner.token).parse().ok()?,
    );
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(2 * 1024 * 1024));
    tokio::time::timeout(
        Duration::from_secs(2),
        tokio_tungstenite::connect_async_with_config(req, Some(config), true),
    )
    .await
    .ok()?
    .ok()
    .map(|(ws, _)| ws)
}

fn http(agent: &ureq::Agent, owner: &Identity, data: &str) -> Result<Reply, &'static str> {
    let response = agent
        .post(&format!("{}/live/speed", owner.base))
        .set("Authorization", &format!("Bearer {}", owner.token))
        .set("Content-Type", "application/json")
        .send_string(data)
        .map_err(|err| match err {
            ureq::Error::Status(404 | 405, _) => "unsupported",
            ureq::Error::Status(401 | 403, _) => "unauthorized",
            _ => "offline",
        })?;
    use std::io::Read;
    serde_json::from_reader(response.into_reader().take(2 * 1024 * 1024)).map_err(|_| "unsupported")
}

fn receive(owner: &Identity, reply: Reply, transport: &'static str, at: Instant) -> bool {
    if reply.version != 1 || reply.device_id != owner.id || reply.peers.len() > 512 {
        return false;
    }
    cache(owner, transport, reply.peers, at);
    true
}

async fn exchange(ws: &mut Socket, owner: &Identity, body: Option<&str>, until: Instant) -> bool {
    if let Some(data) = body {
        if !matches!(
            tokio::time::timeout(Duration::from_secs(1), ws.send(Message::Text(data.into()))).await,
            Ok(Ok(()))
        ) {
            return false;
        }
    }
    while Instant::now() < until {
        let msg = tokio::time::timeout_at(until.into(), ws.next()).await;
        match msg {
            Err(_) => break,
            Ok(Some(Ok(Message::Text(text)))) => {
                let Ok(reply) = serde_json::from_str(&text) else {
                    return false;
                };
                if !receive(owner, reply, "ws", Instant::now()) {
                    return false;
                }
            }
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            _ => return false,
        }
    }
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|c| c.owner == *owner && c.received.elapsed() < Duration::from_secs(3))
}

fn message(owner: &Identity, run: &str, seq: u64, frame: Option<&Frame>) -> String {
    let encode = |f: Option<&Frame>| {
        serde_json::json!({"deviceId":owner.id,"run":run,"seq":seq,"frame":f}).to_string()
    };
    let mut body = encode(frame);
    // The HTTP and WS endpoints both cap live messages at 64 KiB. In a
    // crowded frame keep totals and rates, dropping only excess digests.
    if body.len() > 64 * 1024 {
        if let Some(mut f) = frame.cloned() {
            // Each model's breakdown must be complete or absent. Preserve
            // model totals on overflow so old and new peers still see rates.
            while body.len() > 64 * 1024 {
                let Some(model) = f
                    .models
                    .iter_mut()
                    .filter(|m| !m.parts.is_empty())
                    .max_by_key(|m| m.parts.len())
                else {
                    break;
                };
                model.parts.clear();
                body = encode(Some(&f));
            }
            while body.len() > 64 * 1024 && !(f.session_keys.is_empty() && f.stream_keys.is_empty())
            {
                let excess = (body.len() - 64 * 1024).div_ceil(35);
                let streams = f.stream_keys.len().saturating_sub(excess);
                f.session_keys.truncate(
                    f.session_keys
                        .len()
                        .saturating_sub(excess.saturating_sub(f.stream_keys.len())),
                );
                f.stream_keys.truncate(streams);
                for m in &mut f.models {
                    m.stream_indices.retain(|&i| i < streams);
                }
                body = encode(Some(&f));
            }
        }
    }
    body
}

// Independent of historical sync (including manual sync and upload cursors).
// One sequential publisher per process. Never transmit an aggregated display.
fn worker() {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(2))
        .build();
    let run = uuid::Uuid::new_v4().to_string();
    let mut seq = 0;
    let mut previous: Option<Identity> = None;
    let mut socket = None;
    let mut retry_ws = Instant::now();
    let mut next_http = Instant::now();
    let mut last_idle = false;
    loop {
        let start = Instant::now();
        let cfg = super::load_speed_hud_config();
        let owner = cfg.live_sync.then(identity).flatten();
        if owner != previous {
            socket = None;
            *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
            if let Some(old) = previous
                .take()
                .filter(|old| !cfg.live_sync && identity().as_ref() == Some(old))
            {
                seq += 1;
                let _ = http(&agent, &old, &message(&old, &run, seq, None));
            }
            previous = owner.clone();
            retry_ws = start;
            next_http = start;
            last_idle = false;
        }
        let Some(owner) = owner else {
            if cfg.live_sync {
                std::thread::park_timeout(Duration::from_secs(2));
            } else {
                std::thread::park();
            }
            continue;
        };
        if socket.is_none() && start < next_http && !last_idle {
            std::thread::park_timeout(Duration::from_millis(500));
            continue;
        }
        let snapshot = super::local_snapshot();
        if !ENABLED.load(std::sync::atomic::Ordering::Acquire) {
            continue;
        }
        let frame = Frame::local(&snapshot);
        let idle = frame.models.is_empty() && frame.sessions == 0 && frame.streams == 0;
        let send = !idle || !last_idle || start >= next_http;
        last_idle = idle;
        seq += 1;
        let data = message(&owner, &run, seq, Some(&frame));
        let until = start + Duration::from_millis(500);
        if let Some(ws) = socket.as_mut() {
            if !rt.block_on(exchange(ws, &owner, send.then_some(data.as_str()), until)) {
                socket = None;
                next_http = start;
                retry_ws = start + Duration::from_secs(30);
                last_idle = false;
            } else if send {
                next_http = start + Duration::from_secs(5);
            }
        } else if send {
            let mut failure = None;
            match http(&agent, &owner, &data) {
                Ok(reply) => {
                    let upgrade = reply.websocket && start >= retry_ws;
                    if !receive(&owner, reply, "http", start) {
                        failure = Some("unsupported");
                    } else if upgrade {
                        retry_ws = start + Duration::from_secs(60);
                        socket = rt.block_on(connect(&owner));
                    }
                }
                Err(reason) => failure = Some(reason),
            }
            if let Some(reason) = failure {
                cache(&owner, reason, Vec::new(), Instant::now());
                next_http = start + Duration::from_secs(if reason == "offline" { 3 } else { 30 });
                last_idle = false;
            } else {
                next_http = start
                    + if idle && !cfg.enabled {
                        Duration::from_secs(3)
                    } else if idle {
                        Duration::from_secs(1)
                    } else {
                        Duration::from_millis(500)
                    };
            }
        }
        std::thread::park_timeout(until.saturating_duration_since(Instant::now()));
    }
}

static ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(super) fn configure(enabled: bool) {
    ENABLED.store(enabled, std::sync::atomic::Ordering::Release);
    static THREAD: OnceLock<Option<std::thread::Thread>> = OnceLock::new();
    if enabled {
        THREAD.get_or_init(|| {
            std::thread::Builder::new()
                .name("live-speed".into())
                .spawn(worker)
                .map(|handle| handle.thread().clone())
                .map_err(|e| eprintln!("[live-speed] cannot start: {e}"))
                .ok()
        });
    }
    if let Some(Some(t)) = THREAD.get() {
        t.unpark();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device() -> Identity {
        Identity {
            base: String::new(),
            id: "a".into(),
            name: "Local".into(),
            token: "secret".into(),
        }
    }

    fn local() -> SpeedHudSnapshot {
        SpeedHudSnapshot {
            activity: Default::default(),
            ts: 999,
            window_ms: 3000,
            total_tps: 85.,
            output_usd_per_sec: Some(0.01),
            estimated: false,
            active_streams: 1,
            active_sessions: 1,
            models: vec![SpeedHudModel {
                parts: vec![],
                model_id: "gpt".into(),
                source: "codex".into(),
                provider: "private account".into(),
                tps: 85.,
                measured_tps: 85.,
                estimated_tps: 0.,
                estimated: false,
                streams: 1,
                sessions: 1,
                last_end_ms: 999,
                ttft_ms: Some(100.),
                generation: false,
            }],
            performance: SpeedHudPerformance {
                ttft_samples: 1,
                ttft_avg_ms: Some(100.),
                ttft_min_ms: Some(100.),
                active_requests: 1,
                active_sessions: 1,
                peak_model_tps: Some(85.),
            },
            network: None,
            quota: None,
            today: None,
        }
    }

    fn remote(id: &str) -> Peer {
        Peer {
            id: id.into(),
            name: "remote".into(),
            ttl_ms: 1000,
            frame: Frame {
                session_keys: vec![],
                stream_keys: vec![],
                models: vec![Rate {
                    parts: vec![],
                    stream_indices: vec![],
                    source: "codex".into(),
                    model_id: "gpt".into(),
                    measured: 100.,
                    estimated: 20.,
                    streams: 2,
                    sessions: 2,
                }],
                sessions: 2,
                streams: 2,
                samples: 3,
                latency_sum: 900.,
                latency_min: Some(200.),
                cost: Some(0.02),
            },
        }
    }

    #[test]
    fn distinct_devices_once_and_no_feedback() {
        let original = local();
        let mut s = original.clone();
        let cfg = SpeedHudConfig {
            speed_scope: "all".into(),
            ..Default::default()
        };
        combine(
            &mut s,
            &cfg,
            &device(),
            &[remote("a"), remote("b"), remote("b")],
            0,
            "ws",
        );
        assert_eq!(s.total_tps, 205.);
        assert_eq!(s.models.len(), 1);
        assert_eq!(s.active_sessions, 3);
        assert_eq!(s.performance.ttft_avg_ms, Some(250.));
        assert_eq!(s.performance.ttft_min_ms, Some(100.));
        assert!(s.estimated);
        assert_eq!(s.network.unwrap().devices.len(), 2);
        let wire = message(&device(), "run", 1, Some(&Frame::local(&original)));
        assert!(!wire.contains("private") && !wire.contains("secret") && !wire.contains("quota"));
        assert_eq!(Frame::local(&original).tps(), 85.);
    }

    #[test]
    fn cross_device_union_with_tool_only_and_legacy_frames() {
        let mut s = local();
        s.activity.sessions = vec!["a".repeat(32)];
        s.activity.streams = vec!["b".repeat(32)];
        let mut b = remote("b");
        b.frame.session_keys = vec!["a".repeat(32), "c".repeat(32)];
        b.frame.stream_keys = vec!["b".repeat(32), "d".repeat(32)];
        s.activity
            .model_streams
            .insert(("codex".into(), "gpt".into()), s.activity.streams.clone());
        b.frame.models[0].stream_indices = vec![0, 1];
        let c = Peer {
            id: "c".into(),
            name: "tools".into(),
            ttl_ms: 2000,
            frame: Frame {
                sessions: 2,
                session_keys: vec!["c".repeat(32), "e".repeat(32)],
                ..Default::default()
            },
        };
        let mut cfg = SpeedHudConfig {
            speed_scope: "all".into(),
            ..Default::default()
        };
        for transport in ["ws", "http"] {
            let mut snap = s.clone();
            combine(
                &mut snap,
                &cfg,
                &device(),
                &[b.clone(), c.clone()],
                0,
                transport,
            );
            assert_eq!((snap.active_sessions, snap.active_streams), (3, 2));
            assert_eq!(snap.models[0].streams, 2);
            assert_eq!(
                (
                    snap.performance.active_sessions,
                    snap.performance.active_requests
                ),
                (3, 2)
            );
        }
        cfg.speed_scope = "selected".into();
        cfg.speed_devices = vec!["c".into()];
        combine(&mut s, &cfg, &device(), &[b, c], 0, "ws");
        assert_eq!(
            (s.active_sessions, s.active_streams, s.total_tps),
            (2, 0, 0.)
        );
        let old: Frame = serde_json::from_str(
            r#"{"models":[],"sessions":2,"streams":0,"samples":0,"latencySum":0}"#,
        )
        .unwrap();
        assert!(old.session_keys.is_empty());
    }

    fn request(session: &str, id: &str, tps: f64, estimated: bool) -> Part {
        let sample = super::super::LiveSample {
            session_key: format!("codex:{session}"),
            request_id: id.into(),
            origin_ms: Some(123456),
            source: "codex".into(),
            model_id: "gpt".into(),
            provider: "secret".into(),
            start_ms: 123456,
            end_ms: 126456,
            tokens: tps * 3.,
            provisional: estimated,
            unfinalized: false,
            ttft_ms: None,
            generation: false,
        };
        let mut p = Part::new(&sample, tps);
        p.cost = Some(tps * 0.00001);
        p
    }

    fn with_parts(parts: Vec<Part>) -> SpeedHudSnapshot {
        let mut s = local();
        s.total_tps = parts.iter().map(|p| p.tps).sum();
        s.output_usd_per_sec = parts.iter().map(|p| p.cost).sum();
        let m = &mut s.models[0];
        m.tps = s.total_tps;
        m.measured_tps = parts.iter().filter(|p| !p.estimated).map(|p| p.tps).sum();
        m.estimated_tps = m.tps - m.measured_tps;
        m.parts = parts;
        s
    }

    #[test]
    fn shared_request_and_independent_same_model_requests() {
        let common = request("private-session", "private-response", 50., false);
        let a = with_parts(vec![
            common.clone(),
            request("private-session", "second", 30., false),
        ]);
        let b = with_parts(vec![
            common,
            request("different-session", "private-response", 30., false),
        ]);
        let wire = message(&device(), "run", 1, Some(&Frame::local(&a)));
        assert!(!wire.contains("private") && !wire.contains("123456"));
        let mut peer = remote("b");
        peer.frame = Frame::local(&b);
        for status in ["http", "ws"] {
            let mut s = a.clone();
            combine(
                &mut s,
                &SpeedHudConfig {
                    speed_scope: "all".into(),
                    ..Default::default()
                },
                &device(),
                &[peer.clone(), peer.clone()],
                0,
                status,
            );
            assert_eq!(s.total_tps, 110.);
            assert_eq!(s.models[0].measured_tps, 110.);
            assert!((s.output_usd_per_sec.unwrap() - 0.0011).abs() < 1e-12);
            let devices = s.network.unwrap().devices;
            assert_eq!((devices[0].tps, devices[1].tps), (80., 30.));
        }
        let mut selected = a.clone();
        combine(
            &mut selected,
            &SpeedHudConfig {
                speed_scope: "selected".into(),
                speed_devices: vec!["b".into()],
                ..Default::default()
            },
            &device(),
            &[peer],
            0,
            "ws",
        );
        assert_eq!(selected.total_tps, 80.);
        assert!((selected.output_usd_per_sec.unwrap() - 0.0008).abs() < 1e-12);
    }

    #[test]
    fn measured_and_pending_use_same_window_identity_without_mixing_cost() {
        let mut pending = request("s", "", 130., true);
        pending.cost = None;
        let a = with_parts(vec![pending]);
        let b = with_parts(vec![request("s", "final", 100., false)]);
        for reversed in [false, true] {
            let mut inputs = [("a", Frame::local(&a)), ("b", Frame::local(&b))];
            if reversed {
                inputs.reverse();
            }
            deduplicate(&mut inputs);
            assert_eq!(inputs.iter().map(|(_, f)| f.tps()).sum::<f64>(), 100.);
            assert_eq!(
                inputs.iter().find(|(_, f)| f.tps() > 0.).unwrap().1.cost,
                Some(0.001)
            );
        }
    }

    #[test]
    fn codex_tail_matches_only_an_unambiguous_imported_receipt() {
        let sample = super::super::LiveSample {
            session_key: "codex:s".into(),
            request_id: "resp-1".into(),
            origin_ms: Some(123456),
            source: "codex".into(),
            model_id: "gpt".into(),
            provider: "secret".into(),
            start_ms: 123456,
            end_ms: 126456,
            tokens: 300.,
            provisional: false,
            unfinalized: false,
            ttft_ms: None,
            generation: false,
        };
        let imported = super::super::LiveSample {
            origin_ms: None,
            request_id: "event:13:126456".into(),
            ..sample.clone()
        };
        let other = super::super::LiveSample {
            request_id: "resp-2".into(),
            ..sample.clone()
        };
        let legacy = super::super::LiveSample {
            request_id: String::new(),
            ..sample.clone()
        };
        let frame =
            |row: &super::super::LiveSample| Frame::local(&with_parts(vec![Part::new(row, 100.)]));
        let mut matched = [("a", frame(&sample)), ("b", frame(&imported))];
        deduplicate(&mut matched);
        assert_eq!(matched.iter().map(|(_, f)| f.tps()).sum::<f64>(), 100.);
        let mut no_response_id = [("a", frame(&legacy)), ("b", frame(&imported))];
        deduplicate(&mut no_response_id);
        assert_eq!(
            no_response_id.iter().map(|(_, f)| f.tps()).sum::<f64>(),
            100.
        );
        let mut separate = [("a", frame(&sample)), ("b", frame(&other))];
        deduplicate(&mut separate);
        assert_eq!(separate.iter().map(|(_, f)| f.tps()).sum::<f64>(), 200.);
    }

    #[test]
    fn ambiguous_and_unidentified_requests_are_not_discarded() {
        let a = with_parts(vec![request("s", "one", 50., false)]);
        let b = with_parts(vec![request("s", "two", 50., false)]);
        let c = with_parts(vec![request("s", "", 50., true)]);
        let mut d = Frame::local(&c);
        d.models[0].parts[0].origin = None;
        let mut inputs = [
            ("a", Frame::local(&a)),
            ("b", Frame::local(&b)),
            ("c", Frame::local(&c)),
            ("d", d),
        ];
        deduplicate(&mut inputs);
        assert!(inputs.iter().all(|(_, f)| f.tps() == 50.));
    }

    #[test]
    fn independent_idless_completions_do_not_collapse_by_start() {
        let mut frames = [
            (
                "a",
                Frame::local(&with_parts(vec![request("s", "", 30., false)])),
            ),
            (
                "b",
                Frame::local(&with_parts(vec![request("s", "", 40., false)])),
            ),
        ];
        deduplicate(&mut frames);
        assert_eq!(frames.iter().map(|(_, f)| f.tps()).sum::<f64>(), 70.);
    }

    #[test]
    fn legacy_and_missing_price_do_not_turn_into_free_usage() {
        let shared = request("s", "a", 60., false);
        let mut other = request("s", "b", 20., false);
        other.cost = None;
        let mut inputs = [
            ("a", Frame::local(&with_parts(vec![shared.clone()]))),
            ("b", Frame::local(&with_parts(vec![shared, other]))),
            ("c", Frame::local(&local())),
        ];
        deduplicate(&mut inputs);
        assert_eq!(inputs[1].1.tps(), 20.);
        assert_eq!(inputs[1].1.cost, None);
        assert_eq!(inputs[2].1.tps(), 85.);
        assert_eq!(inputs[2].1.cost, Some(0.01));
    }

    #[test]
    fn crowded_frame_keeps_counts_and_valid_references() {
        let mut frame = Frame::local(&local());
        frame.sessions = 512;
        frame.streams = 512;
        frame.session_keys = (0..512).map(|n| format!("{n:032x}")).collect();
        frame.stream_keys = frame.session_keys.clone();
        frame.models = (0..64)
            .map(|n| Rate {
                source: "codex".into(),
                model_id: format!("{n}{}", "\\".repeat(250)),
                parts: vec![request("s", "a", 2., false); 8],
                measured: 16.,
                streams: 8,
                stream_indices: (n * 8..n * 8 + 8).collect(),
                ..Default::default()
            })
            .collect();
        let body = message(&device(), "run", 1, Some(&frame));
        assert!(body.len() <= 65536);
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        let wire: Frame = serde_json::from_value(value["frame"].clone()).unwrap();
        assert_eq!(
            (wire.sessions, wire.streams, wire.models.len()),
            (512, 512, 64)
        );
        assert!(wire
            .models
            .iter()
            .flat_map(|m| &m.stream_indices)
            .all(|&i| i < wire.stream_keys.len()));
    }

    #[test]
    fn selection_expiry_and_server_failure() {
        let mut cfg = SpeedHudConfig {
            speed_scope: "selected".into(),
            speed_devices: vec!["b".into()],
            ..Default::default()
        };
        for (age, state, want) in [
            (0, "http", 120.),
            (1000, "http", 0.),
            (0, "unsupported", 85.),
            (0, "offline", 85.),
        ] {
            let mut s = local();
            combine(
                &mut s,
                &cfg,
                &device(),
                &[remote("b"), remote("c")],
                age,
                state,
            );
            assert_eq!(s.total_tps, want);
        }
        cfg.speed_scope = "local".into();
        let mut s = local();
        combine(&mut s, &cfg, &device(), &[remote("b")], 0, "ws");
        assert_eq!(s.total_tps, 85.);
    }

    #[test]
    fn remote_only_activity_drives_fastest_and_missing_cost_stays_unknown() {
        let mut s = local();
        s.models.clear();
        s.active_sessions = 0;
        s.active_streams = 0;
        let mut peer = remote("b");
        peer.frame.cost = None;
        peer.frame.models[0].model_id = "deepseek".into();
        let cfg = SpeedHudConfig {
            speed_scope: "all".into(),
            ..Default::default()
        };
        combine(&mut s, &cfg, &device(), &[peer], 0, "ws");
        assert_eq!(s.total_tps, 120.);
        assert_eq!(s.models[0].model_id, "deepseek");
        assert!(s.output_usd_per_sec.is_none());
    }
}
