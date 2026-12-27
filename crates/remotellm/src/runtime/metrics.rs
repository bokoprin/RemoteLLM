use crate::time::now_ms;
use serde_json::{json, Value};

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inference {
    pub responses: u64,
    measured: u64,
    prompt: u64,
    cached: Option<u64>,
    generated: u64,
    prompt_ms: f64,
    decode_ms: f64,
    ttft_ms: f64,
    ttft_count: u64,
}

#[derive(serde::Deserialize)]
struct Timings {
    prompt_n: u32,
    prompt_ms: f64,
    predicted_n: u32,
    predicted_ms: f64,
    cache_n: Option<u32>,
    #[serde(rename = "ttftMs")]
    ttft_ms: Option<f64>,
}

impl Inference {
    pub fn record(&mut self, text: &str) {
        let Ok(t) = serde_json::from_str::<Timings>(text) else { return };
        if !(0.0..=86_400_000.0).contains(&t.prompt_ms)
            || !(0.0..=86_400_000.0).contains(&t.predicted_ms)
            || (t.prompt_n > 0 && t.prompt_ms == 0.0)
            || (t.predicted_n > 0 && t.predicted_ms == 0.0)
        {
            return;
        }
        self.cached = match (self.measured, self.cached, t.cache_n) {
            (0, _, n) => n.map(u64::from),
            (_, Some(total), Some(n)) => Some(total + u64::from(n)),
            _ => None,
        };
        self.measured += 1;
        self.prompt += u64::from(t.prompt_n);
        self.generated += u64::from(t.predicted_n);
        self.prompt_ms += t.prompt_ms;
        self.decode_ms += t.predicted_ms;
        if let Some(ms) = t.ttft_ms.filter(|ms| (0.0..=86_400_000.0).contains(ms)) {
            self.ttft_ms += ms;
            self.ttft_count += 1;
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunMetrics {
    pub inference: Inference,
    pub phase: String,
    pub phase_since: i64,
    pub started_at: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
    pub compaction_ms: i64,
    pub waiting_ms: i64,
    pub tool_count: u32,
    pub active_tool: Option<String>,
}

impl RunMetrics {
    pub fn new() -> Self {
        let now = now_ms();
        Self {
            inference: Inference::default(),
            phase: "llm".into(),
            phase_since: now,
            started_at: now,
            llm_ms: 0,
            tool_ms: 0,
            compaction_ms: 0,
            waiting_ms: 0,
            tool_count: 0,
            active_tool: None,
        }
    }

    pub fn switch(&mut self, next: &str, active_tool: Option<String>) {
        let now = now_ms();
        let delta = (now - self.phase_since).max(0);
        match self.phase.as_str() {
            "llm" => self.llm_ms += delta,
            "tool" => self.tool_ms += delta,
            "compaction" => self.compaction_ms += delta,
            "waiting" => self.waiting_ms += delta,
            _ => {}
        }
        self.phase = next.to_string();
        self.phase_since = now;
        self.active_tool = active_tool;
    }

    pub fn snapshot(&self) -> Value {
        let delta = (now_ms() - self.phase_since).max(0);
        json!({
            "phase": self.phase,
            "llmMs": self.llm_ms + if self.phase == "llm" { delta } else { 0 },
            "toolMs": self.tool_ms + if self.phase == "tool" { delta } else { 0 },
            "compactionMs": self.compaction_ms + if self.phase == "compaction" { delta } else { 0 },
            "toolCount": self.tool_count,
            "activeTool": self.active_tool,
        })
    }
}
