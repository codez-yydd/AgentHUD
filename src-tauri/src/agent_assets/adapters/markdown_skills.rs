//! 多工具共用的目录型和单文件 Skill。扫描与手选导入共用身份规则。
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::{common, zcode::parse_frontmatter};
use crate::agent_assets::adapter::{DiscoveredAsset, FileBrief};
use crate::agent_assets::capabilities::{DSH, KIMI, MINIMAX, OPENCODE};
use crate::agent_assets::{AssetError, AssetKind, Scope};

const FLAT: &str = "markdown-frontmatter";
const DIRECTORY: &str = "skill-dir";

enum Source {
    Directory(PathBuf),
    File(PathBuf),
}

// DSH 的身份由顶层 YAML name 决定，不得用目录名替代缺失字段。
fn dsh_fields(header: &str) -> Option<(String, String)> {
    let yaml = header.strip_prefix("---")?.strip_suffix("---")?;
    let data: yaml_serde::Value = yaml_serde::from_str(yaml).ok()?;
    let name = data.get("name")?.as_str()?.trim();
    let description = data.get("description")?.as_str()?.trim();
    if description.is_empty()
        || name.split('-').any(|part| {
            part.is_empty()
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    {
        return None;
    }
    if ["disableModelInvocation", "modelInvocable", "userInvocable"]
        .iter()
        .any(|k| data.get(*k).is_some())
    {
        return None;
    }
    for key in ["disable-model-invocation", "user-invocable"] {
        if let Some(value) = data.get(key) {
            if value.is_bool() || matches!(value.as_i64(), Some(0 | 1)) {
                continue;
            }
            if !matches!(
                value.as_str()?.to_ascii_lowercase().as_str(),
                "true" | "false" | "yes" | "no" | "on" | "off" | "1" | "0"
            ) {
                return None;
            }
        }
    }
    Some((name.to_owned(), description.to_owned()))
}

impl Source {
    fn asset(self, tool: &str, scope: Scope) -> Result<DiscoveredAsset, AssetError> {
        let (root, entry, stem, format) = match &self {
            Self::Directory(path) => (path.as_path(), "SKILL.md", path.file_name(), DIRECTORY),
            Self::File(path) => (
                path.parent()
                    .ok_or_else(|| AssetError::validation("Skill 缺少父目录"))?,
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default(),
                path.file_stem(),
                FLAT,
            ),
        };
        let stem = stem.and_then(|n| n.to_str()).unwrap_or_default();
        if !common::safe_segment(stem) || !common::safe_segment(entry) {
            return Err(AssetError::validation("Skill 路径不是安全的单段文件名"));
        }
        let fm = common::read_text(&root.join(entry))
            .as_deref()
            .and_then(parse_frontmatter);
        let name = fm.as_ref().and_then(|f| common::scalar_field(f, "name"));
        let mut description = fm
            .as_ref()
            .and_then(|f| common::scalar_field(f, "description"));
        let mut warnings = Vec::new();
        let mut native_id = stem.to_owned();
        if tool == DSH {
            let (id, desc) = fm
                .as_ref()
                .and_then(|f| dsh_fields(f.raw.trim()))
                .filter(|(id, _)| common::safe_segment(id))
                .ok_or_else(|| {
                    AssetError::validation(
                        "DeepSeek Skill 需要有效的小写短横线名称、description 和调用选项",
                    )
                })?;
            native_id = id;
            description = Some(desc);
        } else if tool == MINIMAX {
            if format == FLAT {
                return Err(AssetError::validation(
                    "MiniMax Skill 需选择含 SKILL.md 的目录",
                ));
            }
            if let Some(n) = name.as_ref().filter(|n| common::safe_segment(n)) {
                native_id = n.clone();
            }
        } else if tool == KIMI {
            match &name {
                Some(n) if common::safe_segment(n) => native_id = n.clone(),
                None if format == FLAT => {}
                _ => warnings.push("Kimi Skill 名称缺失或不安全，按文件路径归档".into()),
            }
        }
        if format == FLAT && tool != DSH {
            warnings.push(
                "单文件 Skill 仅归档当前 Markdown 文件，原生导出后请手动放入 skills 目录".into(),
            );
        }
        Ok(DiscoveredAsset {
            tool: tool.into(),
            kind: AssetKind::Skill,
            scope,
            native_id,
            native_format: format.into(),
            display_name: name.unwrap_or_else(|| stem.to_owned()),
            description,
            entry_path: entry.into(),
            warnings,
            source_root: root.to_string_lossy().into_owned(),
        })
    }
}

// 仅根层允许散文件。OpenCode 允许最多六级目录，遇到 Skill 后不再进入其附件。
fn collect(dir: &Path, depth: usize, max_depth: usize, sources: &mut Vec<Source>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    let mut flat = Vec::new();
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !common::safe_segment(&name) || name == "node_modules" {
            continue;
        }
        let Ok(ty) = entry.file_type() else { continue };
        let path = entry.path();
        if ty.is_dir() {
            match std::fs::symlink_metadata(path.join("SKILL.md")) {
                Ok(md) if md.is_file() => sources.push(Source::Directory(path)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && depth + 1 < max_depth => {
                    collect(&path, depth + 1, max_depth, sources);
                }
                _ => {}
            }
        } else if ty.is_file() && depth == 0 && name.ends_with(".md") {
            flat.push(Source::File(path));
        }
    }
    sources.extend(flat);
}

pub(super) fn discover(
    tool: &str,
    scope: Scope,
    roots: Vec<(PathBuf, &'static str)>,
) -> Vec<DiscoveredAsset> {
    let mut by_id: BTreeMap<String, DiscoveredAsset> = BTreeMap::new();
    for (index, (root, label)) in roots.into_iter().enumerate() {
        let mut sources = Vec::new();
        collect(&root, 0, if tool == OPENCODE { 6 } else { 1 }, &mut sources);
        for source in sources {
            if tool == MINIMAX && matches!(source, Source::File(_)) {
                continue;
            }
            // Kimi 按同名目录遮蔽散文件，即使两者声明了不同的 name。
            if tool == KIMI {
                if let Source::File(path) = &source {
                    if path.with_extension("").join("SKILL.md").is_file() {
                        continue;
                    }
                }
            }
            let Ok(mut asset) = source.asset(tool, scope) else {
                continue;
            };
            if let Some(first) = by_id.get_mut(&asset.native_id) {
                first.warnings.push(format!(
                    "同名 skill 也存在于 {}/{}，按来源优先级仅纳管本条",
                    asset.source_root, asset.entry_path
                ));
                continue;
            }
            if index > 0 {
                asset
                    .warnings
                    .push(format!("来源：{label}（兼容读取，安装使用工具专属目录）"));
            }
            by_id.insert(asset.native_id.clone(), asset);
        }
    }
    by_id.into_values().collect()
}

pub(super) fn import(
    tool: &str,
    path: &Path,
    md: &std::fs::Metadata,
) -> Result<DiscoveredAsset, AssetError> {
    // 直接选中 skills/SKILL.md 也只能导入一个文件，避免将整个共享目录归档。
    let at_root = path
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|n| n == "skills" || (tool == OPENCODE && n == "skill"));
    let source = if tool != MINIMAX
        && md.is_file()
        && path.extension().is_some_and(|e| e == "md")
        && (at_root
            || !path
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("SKILL.md")))
    {
        Source::File(path.to_path_buf())
    } else {
        Source::Directory(common::import_skill_root(path, md)?)
    };
    let mut asset = source.asset(tool, Scope::User)?;
    asset.warnings.push("来源：手选原生文件导入".into());
    Ok(asset)
}

/// 单文件根是共享的 skills 目录，绝不能递归打包相邻资源。
pub(super) fn files(
    asset: &DiscoveredAsset,
    warnings: &mut Vec<String>,
) -> Result<Vec<FileBrief>, AssetError> {
    let root = Path::new(&asset.source_root);
    if asset.native_format == FLAT {
        let md = common::validate_import_source(&root.join(&asset.entry_path))?;
        if !md.is_file() {
            return Err(AssetError::validation("Skill 入口不是普通文件"));
        }
        return Ok(vec![FileBrief {
            path: asset.entry_path.clone(),
            size: md.len(),
            executable: false,
            binary: false,
        }]);
    }
    common::walk_skill_dir(root, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_assets::adapter::Adapter;
    use crate::agent_assets::adapters::{kimi::KimiAdapter, opencode::OpencodeAdapter};
    use crate::agent_assets::{bundle, tests_support::temp_root};
    use std::fs;

    #[test]
    fn flat_skill_export_isolated_and_ids_match_import() {
        let home = temp_root("flat-skills");
        let root = home.join(".agents/skills");
        fs::create_dir_all(root.join("demo")).unwrap();
        fs::write(root.join("demo/SKILL.md"), "---\nname: demo\n---\ndir").unwrap();
        fs::write(root.join("demo.md"), "shadowed").unwrap();
        fs::write(root.join("demo/extra.md"), "attachment").unwrap();
        fs::write(root.join("plain.md"), "plain").unwrap();
        fs::write(root.join("unrelated.txt"), "unrelated").unwrap();
        let path = root.join("review.md");
        let content = b"---\nname: check\n---\nreview";
        fs::write(&path, content).unwrap();
        let kimi = KimiAdapter::with_home(home.clone());
        let oc = OpencodeAdapter::with_home(home.clone());
        for (ad, id) in [
            (&kimi as &dyn Adapter, "check"),
            (&oc as &dyn Adapter, "review"),
        ] {
            let items = ad.discover(AssetKind::Skill, Scope::User, None).unwrap();
            assert_eq!(items.len(), 3);
            assert!(items.iter().any(|a| a.native_id == "plain"));
            assert!(items
                .iter()
                .any(|a| a.native_id == "demo" && a.native_format == DIRECTORY));
            let report = ad.import_path(AssetKind::Skill, &path).unwrap();
            assert_eq!(report.asset.native_id, id);
            assert_eq!(report.files.len(), 1);
            let plan = ad
                .plan_export(AssetKind::Skill, Scope::User, id, None)
                .unwrap();
            assert_eq!(plan.native_format, FLAT);
            let packed = bundle::pack_from_disk(Path::new(&plan.source_root), &plan).unwrap();
            let parsed = bundle::parse_bundle(&packed).unwrap();
            assert_eq!(parsed.files.len(), 1);
            assert_eq!(parsed.files[0].0, "review.md");
            assert_eq!(parsed.files[0].1, content);
        }
        let path = root.join("SKILL.md");
        fs::write(&path, "top level").unwrap();
        let report = oc.import_path(AssetKind::Skill, &path).unwrap();
        assert_eq!(report.files.len(), 1);
        assert_eq!(report.asset.native_format, FLAT);
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn kimi_directory_name_wins_even_if_flat_metadata_differs() {
        let home = temp_root("kimi-name");
        let root = home.join(".kimi-code/skills");
        fs::create_dir_all(root.join("demo")).unwrap();
        fs::write(root.join("demo/SKILL.md"), "---\nname: primary\n---\nbody").unwrap();
        fs::write(root.join("demo.md"), "---\nname: shadowed\n---\nbody").unwrap();
        let ad = KimiAdapter::with_home(home.clone());
        let found = ad.discover(AssetKind::Skill, Scope::User, None).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].native_id, "primary");
        assert_eq!(
            ad.import_path(AssetKind::Skill, &root.join("demo"))
                .unwrap()
                .asset
                .native_id,
            "primary"
        );
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn project_grouping_is_bounded_and_specific_to_opencode() {
        let home = temp_root("grouped-skills");
        let project = home.join("project");
        let root = project.join(".agents/skills");
        for dir in [
            "team/review",
            "team/review/inner",
            "node_modules/no",
            ".hidden/no",
            "a/b/c/d/e/six",
            "a/b/c/d/e/f/seven",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("SKILL.md"), "demo").unwrap();
        }
        fs::write(root.join("team/loose.md"), "ignored").unwrap();
        let oc = OpencodeAdapter::with_home(home.clone());
        let items = oc
            .discover(AssetKind::Skill, Scope::Project, Some(&project))
            .unwrap();
        assert_eq!(
            items
                .iter()
                .map(|a| a.native_id.as_str())
                .collect::<Vec<_>>(),
            ["review", "six"]
        );
        let kimi = KimiAdapter::with_home(home.clone());
        assert!(kimi
            .discover(AssetKind::Skill, Scope::Project, Some(&project))
            .unwrap()
            .is_empty());
        let _ = fs::remove_dir_all(home);
    }
}
