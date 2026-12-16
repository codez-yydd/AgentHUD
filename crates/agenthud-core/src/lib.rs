//! Shared, read-only AgentHUD usage pricing calculations.
//!
//! The desktop app reuses the pricing module by path dependency. The CLI entry
//! point and its file/stdin handling live in the private binary module, not here.

pub mod pricing;
pub mod usage;
