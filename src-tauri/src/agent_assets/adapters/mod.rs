//! 各工具的适配器实现（契约 §6/§10）。
//!
//! - `zcode`：A 工作包的**参考实现**；
//! - `codex` / `claude`：C 工作包（TOML / Markdown）；
//! - `kimi` / `opencode`：D 工作包（当前 Markdown、旧 YAML、JSONC 内联）；
//! - `common`：C/D 共用的只读扫描与元数据辅助；
//! - `harness`：DeepSeek Harness 和 MiniMax Code，复用 Markdown 发现与检查。

pub mod claude;
pub mod codex;
pub mod common;
mod dsh_preset;
pub mod harness;
pub mod kimi;
mod markdown_skills;
pub mod opencode;
pub mod zcode;
