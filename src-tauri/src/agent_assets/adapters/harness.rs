//! DeepSeek Harness 与 MiniMax Code 的本地资产。目录解析和安装共用 LayoutEnv。
use super::{common, dsh_preset, markdown_skills, zcode::parse_frontmatter};
use crate::agent_assets::{
    adapter::{
        plan_from_inspection, require_project_root, Adapter, AssetMetadata, DiscoveredAsset,
        ExportPlan, FileBrief, InspectionReport,
    },
    capabilities::{entries_for, CapabilityEntry, DSH, MINIMAX},
    install::{resolve_layout_with, resolve_prompt_layout_with, LayoutEnv},
    registry::ensure_scannable,
    AssetError, AssetKind, Scope,
};
use std::path::Path;

pub struct HarnessAdapter {
    tool: &'static str,
    env: LayoutEnv,
}

type Inspection = (InspectionReport, Option<String>);

impl HarnessAdapter {
    pub fn dsh() -> Self {
        Self {
            tool: DSH,
            env: LayoutEnv::from_process(),
        }
    }
    pub fn minimax() -> Self {
        Self {
            tool: MINIMAX,
            env: LayoutEnv::from_process(),
        }
    }

    fn skills(
        &self,
        scope: Scope,
        project: Option<&Path>,
    ) -> Result<Vec<DiscoveredAsset>, AssetError> {
        let native =
            resolve_layout_with(&self.env, self.tool, AssetKind::Skill, scope, project)?.root;
        let mut roots = vec![(native, "工具专属目录")];
        let base = if scope == Scope::User {
            self.env.home.as_path()
        } else {
            project.ok_or_else(|| AssetError::validation("缺少项目根目录"))?
        };
        if self.tool == MINIMAX {
            roots.push((base.join(".claude/skills"), "Claude 兼容目录"));
            if scope == Scope::User {
                roots.push((base.join(".codex/skills"), "Codex 兼容目录"));
            }
        }
        let shared = if self.tool == DSH && scope == Scope::User {
            self.env.dsh_agents.clone()
        } else {
            base.join(".agents")
        };
        roots.push((shared.join("skills"), "共享 .agents 目录"));
        roots.retain(|(path, _)| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()));
        let mut assets = markdown_skills::discover(self.tool, scope, roots);
        if self.tool == MINIMAX && scope == Scope::User {
            // 各 Agent 的同名 Skill 彼此独立，不能随全局目录一起合并或安装。
            for dir in self.minimax_agent_dirs() {
                let skills = dir.join("skills");
                if !std::fs::symlink_metadata(&skills).is_ok_and(|m| m.is_dir()) {
                    continue;
                }
                for mut asset in
                    markdown_skills::discover(MINIMAX, scope, vec![(skills, "Agent 专属目录")])
                {
                    self.mark_agent_skill(&mut asset);
                    assets.push(asset);
                }
            }
        }
        Ok(assets)
    }

    fn prompts(
        &self,
        scope: Scope,
        project: Option<&Path>,
    ) -> Result<Vec<DiscoveredAsset>, AssetError> {
        let ids: &[&str] = match (self.tool, scope) {
            (DSH, Scope::User) => &["AGENTS", "shared-AGENTS"],
            (DSH, Scope::Project) => &["AGENTS", "CLAUDE", "AGENTS.local", "CLAUDE.local"],
            _ => &["AGENTS"],
        };
        let mut specs = Vec::new();
        for &id in ids {
            let (layout, file_name) =
                resolve_prompt_layout_with(&self.env, self.tool, scope, id, project)?;
            if !std::fs::symlink_metadata(layout.root.join(file_name)).is_ok_and(|md| md.is_file())
            {
                continue;
            }
            specs.push(common::PromptSpec {
                native_id: id,
                display_name: if id == "shared-AGENTS" {
                    "共享 AGENTS.md"
                } else {
                    file_name
                },
                file_name,
                dir: layout.root,
                warnings: if layout.shared {
                    vec!["该提示词可能被其他工具共同读取".into()]
                } else {
                    vec![]
                },
            });
        }
        Ok(common::discover_prompts(self.tool, scope, specs))
    }

    fn presets(
        &self,
        scope: Scope,
        project: Option<&Path>,
    ) -> Result<Vec<dsh_preset::Preset>, AssetError> {
        let root = match scope {
            Scope::User => self.env.dsh_home.as_path(),
            Scope::Project => project
                .filter(|p| p.is_absolute())
                .ok_or_else(|| AssetError::validation("请选择项目根目录的绝对路径"))?,
        };
        Ok(dsh_preset::discover(root, scope))
    }

    fn minimax_agent_dirs(&self) -> Vec<std::path::PathBuf> {
        let root = self.env.minimax_home.join("agents");
        if !std::fs::symlink_metadata(&root).is_ok_and(|m| m.is_dir()) {
            return Vec::new();
        }
        let mut dirs: Vec<_> = std::fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && e.file_name().to_str().is_some_and(common::safe_segment)
            })
            .map(|e| e.path())
            .collect();
        dirs.sort();
        dirs
    }

    fn mark_agent_skill(&self, asset: &mut DiscoveredAsset) {
        let root = Path::new(&asset.source_root);
        let Ok(rel) = root.strip_prefix(self.env.minimax_home.join("agents")) else {
            return;
        };
        let parts: Vec<_> = rel.iter().collect();
        if parts.len() != 3 || parts[1] != "skills" {
            return;
        }
        let Some(agent) = parts[0].to_str().filter(|s| common::safe_segment(s)) else {
            return;
        };
        asset.native_id = format!("{agent}/{}", asset.native_id);
        asset.display_name = format!("{agent} · {}", asset.display_name);
        asset.native_format = "minimax-agent-skill".into();
        asset.warnings.push(format!(
            "仅供 Agent {agent} 使用，导出后请手动恢复到该 Agent 的 skills 目录"
        ));
    }

    fn minimax_agents(&self) -> Vec<DiscoveredAsset> {
        self.minimax_agent_dirs()
            .into_iter()
            .filter_map(|dir| minimax_agent(&dir.join("agent.md")).ok())
            .collect()
    }

    fn lookup(
        &self,
        kind: AssetKind,
        scope: Scope,
        id: &str,
        project: Option<&Path>,
    ) -> Result<Inspection, AssetError> {
        let missing =
            || AssetError::not_found(format!("未找到 {} 资源 {id}，请重新扫描", self.tool));
        if self.tool == DSH && kind == AssetKind::Agent {
            return self
                .presets(scope, project)?
                .into_iter()
                .find(|p| p.asset.native_id == id)
                .map(|p| p.inspect())
                .ok_or_else(missing);
        }
        let asset = self
            .discover(kind, scope, project)?
            .into_iter()
            .find(|a| a.native_id == id)
            .ok_or_else(missing)?;
        inspect_asset(asset)
    }

    fn from_path(&self, kind: AssetKind, path: &Path) -> Result<Inspection, AssetError> {
        let md = common::validate_import_source(path)?;
        match kind {
            AssetKind::Agent if self.tool == DSH => Ok(dsh_preset::import(path, &md)?.inspect()),
            AssetKind::Agent => inspect_asset(minimax_agent(path)?),
            AssetKind::Skill => {
                let mut asset = markdown_skills::import(self.tool, path, &md)?;
                if self.tool == MINIMAX {
                    self.mark_agent_skill(&mut asset);
                }
                inspect_asset(asset)
            }
            AssetKind::Prompt => {
                let ids: &[&str] = if self.tool == DSH {
                    &["AGENTS", "CLAUDE", "AGENTS.local", "CLAUDE.local"]
                } else {
                    &["AGENTS"]
                };
                let mut report = common::import_prompt_path(self.tool, path, ids)?;
                if self.tool == DSH && path == self.env.dsh_agents.join("AGENTS.md") {
                    report.asset.native_id = "shared-AGENTS".into();
                }
                Ok((report, None))
            }
        }
    }
}

fn minimax_agent(path: &Path) -> Result<DiscoveredAsset, AssetError> {
    let md = common::validate_import_source(path)?;
    common::ensure_agent_file(path, &md, &[".md"])?;
    let root = path
        .parent()
        .ok_or_else(|| AssetError::validation("缺少 Agent 目录"))?;
    let file = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if !file.eq_ignore_ascii_case("agent.md") {
        return Err(AssetError::validation(
            "请选择 MiniMax 自定义 Agent 的 agent.md",
        ));
    }
    let id = root
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| common::safe_segment(s))
        .ok_or_else(|| AssetError::validation("MiniMax Agent 目录名无效"))?;
    let fm = common::read_text(path)
        .as_deref()
        .and_then(parse_frontmatter);
    let field = |k| fm.as_ref().and_then(|f| common::scalar_field(f, k));
    Ok(DiscoveredAsset {
        tool: MINIMAX.into(),
        scope: Scope::User,
        kind: AssetKind::Agent,
        native_format: "markdown-frontmatter".into(),
        native_id: id.into(),
        display_name: field("name").unwrap_or_else(|| id.to_string()),
        description: field("description"),
        source_root: root.to_string_lossy().into_owned(),
        entry_path: file.into(),
        warnings: vec![
            "只归档 agent.md，独立 Skill、工作区、渠道授权和应用内注册信息不随文件迁移".into(),
        ],
    })
}

fn inspect_asset(asset: DiscoveredAsset) -> Result<Inspection, AssetError> {
    if asset.kind == AssetKind::Prompt {
        return Ok((common::inspect_prompt(&asset)?, None));
    }
    let path = Path::new(&asset.source_root).join(&asset.entry_path);
    let md = common::validate_import_source(&path)?;
    if !md.is_file() {
        return Err(AssetError::validation("资源入口必须为普通文件"));
    }
    let mut warnings = asset.warnings.clone();
    let files = if asset.kind == AssetKind::Skill {
        markdown_skills::files(&asset, &mut warnings)?
    } else {
        vec![FileBrief {
            path: asset.entry_path.clone(),
            size: md.len(),
            binary: false,
            executable: false,
        }]
    };
    let mut metadata = AssetMetadata {
        name: Some(asset.display_name.clone()),
        description: asset.description.clone(),
        ..Default::default()
    };
    let text = common::read_text(&path).unwrap_or_default();
    let mut sensitive_fields = common::scan_prompt_sensitive(&asset.entry_path, &text);
    if let Some(fm) = parse_frontmatter(&text) {
        metadata.parsed_ok = true;
        metadata.model = common::scalar_field(&fm, "model");
        metadata.tools = common::tools_from_frontmatter(&fm);
        sensitive_fields.extend(common::frontmatter_sensitive_hints(&asset.entry_path, &fm));
        metadata.frontmatter_raw = Some(fm.raw);
    } else {
        metadata.parse_error = Some("未找到完整 frontmatter，按原文归档".into());
    }
    Ok((
        InspectionReport {
            asset,
            metadata,
            files,
            sensitive_fields,
            warnings,
            external_references: vec![],
        },
        None,
    ))
}

fn plan(scope: Scope, (report, fragment): Inspection) -> ExportPlan {
    let mut plan = plan_from_inspection(report.asset.kind, scope, &report);
    plan.inline_fragment = fragment;
    plan.external_references = report.external_references;
    plan
}

impl Adapter for HarnessAdapter {
    fn tool(&self) -> &'static str {
        self.tool
    }
    fn capabilities(&self) -> Vec<CapabilityEntry> {
        entries_for(self.tool)
    }
    fn discover(
        &self,
        kind: AssetKind,
        scope: Scope,
        project: Option<&Path>,
    ) -> Result<Vec<DiscoveredAsset>, AssetError> {
        ensure_scannable(self.tool, kind, scope)?;
        require_project_root(scope, project)?;
        match kind {
            AssetKind::Agent if self.tool == DSH => Ok(self
                .presets(scope, project)?
                .into_iter()
                .map(|p| p.asset)
                .collect()),
            AssetKind::Agent => Ok(self.minimax_agents()),
            AssetKind::Skill => self.skills(scope, project),
            AssetKind::Prompt => self.prompts(scope, project),
        }
    }
    fn inspect(
        &self,
        kind: AssetKind,
        scope: Scope,
        id: &str,
        project: Option<&Path>,
    ) -> Result<InspectionReport, AssetError> {
        Ok(self.lookup(kind, scope, id, project)?.0)
    }
    fn plan_export(
        &self,
        kind: AssetKind,
        scope: Scope,
        id: &str,
        project: Option<&Path>,
    ) -> Result<ExportPlan, AssetError> {
        Ok(plan(scope, self.lookup(kind, scope, id, project)?))
    }
    fn import_path(&self, kind: AssetKind, path: &Path) -> Result<InspectionReport, AssetError> {
        Ok(self.from_path(kind, path)?.0)
    }
    fn plan_export_from_source(
        &self,
        kind: AssetKind,
        scope: Scope,
        path: &Path,
    ) -> Result<ExportPlan, AssetError> {
        ensure_scannable(self.tool, kind, scope)?;
        Ok(plan(scope, self.from_path(kind, path)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_assets::{bundle, install, tests_support::temp_root};
    use std::fs;
    fn adapter(tool: &'static str, home: &Path) -> HarnessAdapter {
        let mut env = LayoutEnv::from_process();
        env.home = home.into();
        env.dsh_home = home.join("dsh-custom");
        env.dsh_agents = home.join("shared");
        env.minimax_home = home.join("mini-custom");
        HarnessAdapter { tool, env }
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    const SKILL: &str = "---\r\nname: build-doc\r\ndescription: generate docs\r\n---\r\nbody";
    const PRESET: &str = "- id: preset-review\n  name: '@deepseek-ai/dsh-agent-preset'\n  config:\n    id: review\n    name: Review\n    plugins:\n      - name: check\n        if: !!js 'enabled'\n";

    #[test]
    fn dsh_profile_isolated_preset_round_trip() {
        let home = temp_root("dsh-profile");
        let ad = adapter(DSH, &home);
        let patch = format!(
            "- name: unrelated\n  config: ignored\n{PRESET}- name: unrelated2\n  config: private\n"
        );
        write(&home, "dsh-custom/profiles/dev/cordis.patch.yml", &patch);
        let plan = ad
            .plan_export(AssetKind::Agent, Scope::User, "review", None)
            .unwrap();
        assert_eq!(plan.external_references, ["check"]);
        let parsed = bundle::parse_bundle(&bundle::pack_plan(&plan).unwrap()).unwrap();
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].1, PRESET.as_bytes());
        write(&home, "import.yaml", PRESET);
        let manual = ad
            .plan_export_from_source(AssetKind::Agent, Scope::User, &home.join("import.yaml"))
            .unwrap();
        assert_eq!(manual.inline_fragment, plan.inline_fragment);
        assert!(ad
            .import_path(AssetKind::Agent, &home.join("missing.yaml"))
            .is_err());
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn project_bundle_only_reads_declared_local_files() {
        let home = temp_root("dsh-bundle");
        let ad = adapter(DSH, &home);
        let project = home.join("project");
        write(&home, "outside.yml", PRESET);
        write(
            &project,
            "package.json",
            r#"{"dsh":{"bundle":{"patch":["../outside.yml","./local.yml"]}}}"#,
        );
        assert!(ad
            .discover(AssetKind::Agent, Scope::Project, Some(&project))
            .unwrap()
            .is_empty());
        write(&project, "local.yml", PRESET);
        assert_eq!(
            ad.discover(AssetKind::Agent, Scope::Project, Some(&project))
                .unwrap()
                .len(),
            1
        );
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn dsh_skill_discovery_and_flat_install() {
        let home = temp_root("dsh-skill");
        let ad = adapter(DSH, &home);
        write(&home, "dsh-custom/skills/flat.md", SKILL);
        write(
            &home,
            "dsh-custom/skills/other.md",
            "---\nname: Invalid_Name\ndescription: x\n---\n",
        );
        write(
            &home,
            "dsh-custom/skills/no-desc.md",
            "---\nname: no-desc\n---\n",
        );
        write(&home, "shared/skills/demo/SKILL.md", SKILL);
        let items = ad.discover(AssetKind::Skill, Scope::User, None).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].native_id, "build-doc");
        assert_eq!(items[0].entry_path, "flat.md");
        assert!(items[0].warnings.iter().any(|w| w.contains("同名")));
        let plan = ad
            .plan_export(AssetKind::Skill, Scope::User, "build-doc", None)
            .unwrap();
        let parsed = bundle::parse_bundle(&bundle::pack_plan(&plan).unwrap()).unwrap();
        assert_eq!(parsed.files.len(), 1);
        let layout =
            resolve_layout_with(&ad.env, DSH, AssetKind::Skill, Scope::Project, Some(&home))
                .unwrap();
        install::install_parsed(&parsed, &layout, false).unwrap();
        assert_eq!(
            fs::read(home.join(".dsh/skills/build-doc.md")).unwrap(),
            SKILL.as_bytes()
        );
        assert_eq!(
            ad.discover(AssetKind::Skill, Scope::Project, Some(&home))
                .unwrap()
                .len(),
            1
        );
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn minimax_only_archives_custom_agent_file() {
        let home = temp_root("mm-agent");
        let ad = adapter(MINIMAX, &home);
        write(&home, "mini-custom/agents/review/agent.md", SKILL);
        write(&home, "mini-custom/agents/review/session.json", "private");
        write(&home, "mini-custom/agents/.builtin/agent.md", "builtin");
        let items = ad.discover(AssetKind::Agent, Scope::User, None).unwrap();
        assert_eq!(items.len(), 1);
        let plan = ad
            .plan_export(AssetKind::Agent, Scope::User, "review", None)
            .unwrap();
        assert_eq!(plan.entry_path, "agent.md");
        let parsed = bundle::parse_bundle(&bundle::pack_plan(&plan).unwrap()).unwrap();
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].1, SKILL.as_bytes());
        assert!(ad
            .discover(AssetKind::Agent, Scope::Project, Some(&home))
            .is_err());
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn minimax_compat_priority_and_directory_install() {
        let home = temp_root("mm-skill");
        let ad = adapter(MINIMAX, &home);
        for root in [".agents", ".codex", ".claude"] {
            write(&home, &format!("{root}/skills/demo/SKILL.md"), SKILL);
        }
        write(&home, ".claude/skills/demo/scripts/run.sh", "echo test");
        write(&home, ".claude/skills/other.md", "ignored");
        let items = ad.discover(AssetKind::Skill, Scope::User, None).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].source_root.contains(".claude"));
        let plan = ad
            .plan_export(AssetKind::Skill, Scope::User, "build-doc", None)
            .unwrap();
        let parsed = bundle::parse_bundle(&bundle::pack_plan(&plan).unwrap()).unwrap();
        assert_eq!(parsed.files.len(), 2);
        let layout =
            resolve_layout_with(&ad.env, MINIMAX, AssetKind::Skill, Scope::User, None).unwrap();
        install::install_parsed(&parsed, &layout, false).unwrap();
        assert!(home
            .join("mini-custom/skills/build-doc/scripts/run.sh")
            .is_file());
        assert!(ad.discover(AssetKind::Skill, Scope::User, None).unwrap()[0]
            .source_root
            .contains("mini-custom"));
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn prompt_paths_match_install_allowlist() {
        let home = temp_root("harness-prompts");
        for rel in [
            "dsh-custom/AGENTS.md",
            "shared/AGENTS.md",
            "mini-custom/AGENTS.md",
            "AGENTS.md",
            "CLAUDE.md",
            "AGENTS.local.md",
            "CLAUDE.local.md",
        ] {
            write(&home, rel, "# rules");
        }
        for tool in [DSH, MINIMAX] {
            let ad = adapter(tool, &home);
            for (scope, expected) in [(Scope::User, 2), (Scope::Project, 4)] {
                let items = ad.discover(AssetKind::Prompt, scope, Some(&home)).unwrap();
                assert_eq!(items.len(), if tool == DSH { expected } else { 1 });
                for item in items {
                    let p = ad
                        .plan_export(AssetKind::Prompt, scope, &item.native_id, Some(&home))
                        .unwrap();
                    assert_eq!(p.files.len(), 1);
                    let (layout, entry) = resolve_prompt_layout_with(
                        &ad.env,
                        tool,
                        scope,
                        &item.native_id,
                        Some(&home),
                    )
                    .unwrap();
                    assert_eq!(Path::new(&p.source_root), layout.root);
                    assert_eq!(p.entry_path, entry);
                }
                assert!(
                    resolve_prompt_layout_with(&ad.env, tool, scope, "../other", Some(&home))
                        .is_err()
                );
            }
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn minimax_agent_skills_stay_separate_from_global() {
        let home = temp_root("mini-agent-skill");
        let ad = adapter(MINIMAX, &home);
        for rel in [
            "mini-custom/skills/build-doc",
            "mini-custom/agents/editor/skills/build-doc",
            "mini-custom/agents/test/skills/build-doc",
            "mini-custom/agents/.builtin/skills/build-doc",
        ] {
            write(&home, &format!("{rel}/SKILL.md"), SKILL);
        }
        let items = ad.discover(AssetKind::Skill, Scope::User, None).unwrap();
        assert_eq!(items.len(), 3);
        let plan = ad
            .plan_export(AssetKind::Skill, Scope::User, "editor/build-doc", None)
            .unwrap();
        assert_eq!(plan.native_format, "minimax-agent-skill");
        let pkg = bundle::pack_plan(&plan).unwrap();
        assert!(install::export_bundle(&pkg, &home.join("out"), false).is_ok());
        let manual = ad
            .import_path(
                AssetKind::Skill,
                &home.join("mini-custom/agents/editor/skills/build-doc"),
            )
            .unwrap();
        assert_eq!(manual.asset.native_id, "editor/build-doc");
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn dsh_multiline_prompt_is_not_stripped_or_merged() {
        let home = temp_root("dsh-prompt-yaml");
        let ad = adapter(DSH, &home);
        let raw = PRESET.replace(
            "    plugins:",
            "    description: |\n      # keep this heading\n      ---\n      details\n    plugins:",
        );
        write(
            &home,
            "dsh-custom/cordis.patch.yml",
            &format!("{raw}---\nname: unrelated\nconfig: private\n"),
        );
        let plan = ad
            .plan_export(AssetKind::Agent, Scope::User, "review", None)
            .unwrap();
        assert_eq!(plan.inline_fragment.as_deref(), Some(raw.as_str()));
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn real_directory_harness_gated() {
        if std::env::var_os("AGENTHUD_AGENT_ASSETS_REALDIR").is_none() {
            return;
        }
        for ad in [HarnessAdapter::dsh(), HarnessAdapter::minimax()] {
            for kind in [AssetKind::Agent, AssetKind::Skill] {
                let items = ad.discover(kind, Scope::User, None).unwrap();
                println!("真实目录 {} {}: {} 个", ad.tool, kind.as_str(), items.len());
                for item in items {
                    let plan = ad
                        .plan_export(kind, Scope::User, &item.native_id, None)
                        .unwrap();
                    let bundle = bundle::pack_plan(&plan).unwrap();
                    bundle::parse_bundle(&bundle).unwrap();
                }
            }
        }
    }
}
