//! 工具 ID → 适配器实例的分发注册表。
//!
//! 已登记七款工具，具体资源及作用域由能力矩阵控制。

use std::sync::OnceLock;

use crate::agent_assets::adapter::Adapter;
use crate::agent_assets::adapters::claude::ClaudeAdapter;
use crate::agent_assets::adapters::codex::CodexAdapter;
use crate::agent_assets::adapters::harness::HarnessAdapter;
use crate::agent_assets::adapters::kimi::KimiAdapter;
use crate::agent_assets::adapters::opencode::OpencodeAdapter;
use crate::agent_assets::adapters::zcode::ZcodeAdapter;
use crate::agent_assets::capabilities::{self, CapabilityEntry};
use crate::agent_assets::{AssetError, AssetKind, Scope};

/// 已注册的适配器（顺序无关；查找按 tool 精确匹配）。
fn registry() -> &'static Vec<Box<dyn Adapter>> {
    static REGISTRY: OnceLock<Vec<Box<dyn Adapter>>> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        vec![
            Box::new(ZcodeAdapter::new()),
            Box::new(CodexAdapter::new()),
            Box::new(ClaudeAdapter::new()),
            Box::new(KimiAdapter::new()),
            Box::new(OpencodeAdapter::new()),
            Box::new(HarnessAdapter::dsh()),
            Box::new(HarnessAdapter::minimax()),
        ]
    })
}

/// 按工具 ID 取适配器。
pub fn adapter_for(tool: &str) -> Result<&'static dyn Adapter, AssetError> {
    registry()
        .iter()
        .find(|a| a.tool() == tool)
        .map(|a| a.as_ref())
        .ok_or_else(|| AssetError::adapter_not_found(format!("未知工具 ID: {tool}")))
}

/// 全量能力矩阵（契约 §5）。
pub fn all_capabilities() -> Vec<CapabilityEntry> {
    capabilities::all_entries()
}

/// 便捷转发：命令层本地预检某组合是否可扫描/可归档（契约 §5.1）。
pub fn ensure_scannable(tool: &str, kind: AssetKind, scope: Scope) -> Result<(), AssetError> {
    if capabilities::has_capability(tool, kind, scope, capabilities::CapabilityBit::Scannable) {
        Ok(())
    } else {
        Err(AssetError::capability_unsupported(format!(
            "工具 {tool} 的 {} @ {} 组合未声明可扫描能力",
            kind.as_str(),
            scope.as_str()
        )))
    }
}

/// 同上：归档能力预检（plan_export / pack 入口共用）。
pub fn ensure_archivable(tool: &str, kind: AssetKind, scope: Scope) -> Result<(), AssetError> {
    if capabilities::has_capability(tool, kind, scope, capabilities::CapabilityBit::Archivable) {
        Ok(())
    } else {
        Err(AssetError::capability_unsupported(format!(
            "工具 {tool} 的 {} @ {} 组合未声明可归档能力",
            kind.as_str(),
            scope.as_str()
        )))
    }
}
