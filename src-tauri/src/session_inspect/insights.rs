//! Bounded evidence for a single session. Never compare concurrent task members.
use super::{
    lineage::{task_request, TaskRequest},
    ContextPoint, RequestLogRow,
};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, Default)]
pub struct TaskInsights {
    pub failures: i64,
    pub failed_usd: f64,
    pub failed_cny: f64,
    pub unpriced_failures: i64,
    pub last_failure: Option<TaskRequest>,
    pub switches: usize,
    pub last_switch: Option<[TaskRequest; 2]>,
    pub phases: Option<[Phase; 2]>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Phase {
    start: i64,
    end: i64,
    samples: usize,
    mean_prompt: f64,
    cache_ratio: Option<f64>,
}

impl TaskInsights {
    pub(super) fn compare_models(
        &mut self,
        (a, pa, ca): (&RequestLogRow, i64, Option<f64>),
        (b, pb, cb): (&RequestLogRow, i64, Option<f64>),
        fx: f64,
    ) {
        if a.model_id.is_empty()
            || b.model_id.is_empty()
            || a.model_id == b.model_id
            || a.started_at >= b.started_at
        {
            return;
        }
        self.switches += 1;
        self.last_switch = Some([
            task_request(a, pa, ca, fx, None),
            task_request(b, pb, cb, fx, None),
        ]);
    }

    // Compare equal-sized chronological samples before chart downsampling.
    // Omit the median for odd sample counts. Weight cache hits by prompt size.
    pub(super) fn compare_phases(&mut self, points: &[ContextPoint]) {
        let n = points.len() / 2;
        if n < 2 {
            return;
        }
        let phase = |rows: &[ContextPoint]| {
            let total: f64 = rows.iter().map(|r| r.prompt_tokens as f64).sum();
            let cached = rows.iter().try_fold(0.0, |sum, r| {
                let rate = r.cache_ratio.filter(|v| (0.0..=1.0).contains(v))?;
                Some(sum + rate * r.prompt_tokens as f64)
            });
            Phase {
                start: rows[0].ts,
                end: rows[n - 1].ts,
                samples: n,
                mean_prompt: total / n as f64,
                cache_ratio: cached.map(|value| value / total),
            }
        };
        self.phases = Some([phase(&points[..n]), phase(&points[points.len() - n..])]);
    }
}
