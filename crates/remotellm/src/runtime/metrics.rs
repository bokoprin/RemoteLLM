use crate::time::now_ms;
use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub struct RunMetrics {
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
