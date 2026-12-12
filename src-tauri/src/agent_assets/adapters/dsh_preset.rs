//! Cordis 声明是插件列表。只读选中声明，不启动 DSH、不执行 !!js、不打包整个 profile。
use super::common;
use crate::agent_assets::{
    adapter::{AssetMetadata, DiscoveredAsset, FileBrief, InspectionReport},
    capabilities::DSH,
    safety, AssetError, AssetKind, Scope,
};
use std::path::Path;

const PLUGIN: &str = "@deepseek-ai/dsh-agent-preset";

pub(super) struct Preset {
    pub asset: DiscoveredAsset,
    fragment: String,
    dependencies: Vec<String>,
}

impl Preset {
    pub fn inspect(self) -> (InspectionReport, Option<String>) {
        let entry = &self.asset.entry_path;
        let mut sensitive_fields = common::scan_prompt_sensitive(entry, &self.fragment);
        for line in self.fragment.lines().take(1000) {
            if let Some((key, _)) = line.trim().split_once(':') {
                if common::sensitive_key(key) {
                    common::push_sensitive(
                        &mut sensitive_fields,
                        entry,
                        "插件配置",
                        "预设可能含环境变量或凭据，上传前请检查",
                    );
                    break;
                }
            }
        }
        let report = InspectionReport {
            metadata: AssetMetadata {
                name: Some(self.asset.display_name.clone()),
                description: self.asset.description.clone(),
                parsed_ok: true,
                ..Default::default()
            },
            files: vec![FileBrief {
                path: entry.clone(),
                size: self.fragment.len() as u64,
                executable: false,
                binary: false,
            }],
            sensitive_fields,
            warnings: self.asset.warnings.clone(),
            external_references: self.dependencies,
            asset: self.asset,
        };
        (report, Some(self.fragment))
    }
}

// 仅处理独立声明或顶层块列表。先隔离一行并独立解析，禁止引用同文件其他行的锚点。
// 保留 YAML 原文，包括条件标签。永不将邻近插件、凭据、配置注释拼入片段。
fn parse_row(raw: &str, path: &Path, scope: Scope) -> Option<Preset> {
    if !raw.contains(PLUGIN) {
        return None;
    }
    let doc: yaml_serde::Value = yaml_serde::from_str(raw).ok()?;
    let row = match doc.as_sequence().map(Vec::as_slice) {
        Some([item]) => item,
        None => &doc,
        _ => return None,
    };
    if row.get("name")?.as_str()? != PLUGIN {
        return None;
    }
    let config = row.get("config")?;
    let id = config.get("id")?.as_str()?.trim();
    if !common::safe_segment(id) {
        return None;
    }
    let plugins = config.get("plugins")?.as_sequence()?;
    let dependencies = plugins
        .iter()
        .filter_map(|plugin| plugin.get("name")?.as_str().map(String::from))
        .collect();
    let display = config.get("name").and_then(|n| n.as_str()).unwrap_or(id);
    let description = config
        .get("description")
        .and_then(|n| n.as_str())
        .map(String::from);
    let asset = DiscoveredAsset {
        tool: DSH.into(),
        kind: AssetKind::Agent,
        scope,
        native_format: "dsh-preset".into(),
        native_id: id.into(),
        display_name: display.into(),
        description,
        source_root: path.parent()?.to_string_lossy().into_owned(),
        entry_path: format!("{id}.yml"),
        warnings: vec![format!(
            "来源文件 {}。只导出此预设，插件依赖需另行安装。未执行脚本或写入 Cordis 配置。",
            path.file_name()?.to_string_lossy()
        )],
    };
    Some(Preset {
        asset,
        fragment: raw.to_string(),
        dependencies,
    })
}

fn parse(text: &str, path: &Path, scope: Scope) -> Vec<Preset> {
    let text = text.trim_start_matches('\u{feff}');
    let mut result = Vec::new();
    let mut row = String::new();
    let mut indent = None;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let depth = line.len() - trimmed.len();
        // 文档边界只在第 0 列有效，缩进后的 #、--- 可能是多行提示词正文。
        if depth == 0 && matches!(trimmed.trim_end(), "---" | "...") {
            result.extend(parse_row(&row, path, scope));
            row.clear();
            indent = None;
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            if !row.is_empty() && (trimmed.is_empty() || depth > indent.unwrap_or(0)) {
                row.push_str(line);
            }
            continue;
        }
        let base = *indent.get_or_insert(depth);
        if depth == base
            && (trimmed.starts_with("- ") || trimmed.trim_end() == "-")
            && !row.is_empty()
        {
            result.extend(parse_row(&row, path, scope));
            row.clear();
        }
        row.push_str(line);
    }
    result.extend(parse_row(&row, path, scope));
    result
}

pub(super) fn import(path: &Path, md: &std::fs::Metadata) -> Result<Preset, AssetError> {
    common::ensure_agent_file(path, md, &[".yaml", ".yml"])?;
    if md.len() > crate::agent_assets::bundle::MAX_FILE_BYTES {
        return Err(AssetError::validation("预设文件超过单文件大小上限"));
    }
    let text =
        common::read_text(path).ok_or_else(|| AssetError::validation("无法读取 Cordis YAML"))?;
    let mut items = parse(&text, path, Scope::User);
    if items.len() != 1 {
        return Err(AssetError::validation(
            "请选择只含一条有效 dsh-agent-preset 声明的 YAML 文件，多条声明请使用扫描",
        ));
    }
    Ok(items.remove(0))
}

fn read_at(root: &Path, rel: &str, scope: Scope, out: &mut Vec<Preset>) {
    if !rel.ends_with(".yml") && !rel.ends_with(".yaml") {
        return;
    }
    if safety::validate_relative_path(rel).is_err() {
        return;
    }
    if let Ok(bytes) = safety::read_file_safely(root, rel) {
        if bytes.len() as u64 > crate::agent_assets::bundle::MAX_FILE_BYTES {
            return;
        }
        if let Ok(text) = std::str::from_utf8(&bytes) {
            out.extend(parse(text, &root.join(rel), scope));
        }
    }
}

fn bundle(root: &Path, scope: Scope, out: &mut Vec<Preset>) {
    let Ok(bytes) = safety::read_file_safely(root, "package.json") else {
        return;
    };
    let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return;
    };
    let Some(patch) = pkg.pointer("/dsh/bundle/patch") else {
        return;
    };
    let paths = patch
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(patch));
    for p in paths.iter().filter_map(|p| p.as_str()) {
        let rel = p.strip_prefix("./").unwrap_or(p);
        read_at(root, rel, scope, out);
    }
}

pub(super) fn discover(root: &Path, scope: Scope) -> Vec<Preset> {
    let mut found = Vec::new();
    if scope == Scope::Project {
        bundle(root, scope, &mut found);
    } else {
        read_at(root, "cordis.patch.yml", scope, &mut found);
        let profiles = root.join("profiles");
        if std::fs::symlink_metadata(&profiles).is_ok_and(|m| m.is_dir()) {
            let mut entries: Vec<_> = std::fs::read_dir(&profiles)
                .into_iter()
                .flatten()
                .flatten()
                .collect();
            entries.sort_by_key(|e| e.file_name());
            for e in entries {
                if !e.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                read_at(&e.path(), "cordis.patch.yml", scope, &mut found);
                read_at(&e.path(), "cordis.yml", scope, &mut found);
            }
        }
    }
    let mut unique = std::collections::BTreeMap::<String, Preset>::new();
    for item in found {
        if let Some(existing) = unique.get_mut(&item.asset.native_id) {
            existing.asset.warnings.push(format!(
                "其他配置也声明了同名预设，当前只展示首条。另一来源为 {}",
                item.asset.source_root
            ));
        } else {
            unique.insert(item.asset.native_id.clone(), item);
        }
    }
    unique.into_values().collect()
}
