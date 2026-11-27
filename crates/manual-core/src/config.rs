use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_BRIEF: &str =
    "# マニュアル作成の指示\n\n## 対象読者\n\n## 目的\n\n## 含める操作\n\n## 追加の指示\n";

#[cfg(test)]
mod cli_model_tests {
    use super::*;
    #[test]
    fn cli_models_are_independent_and_survive_other_settings_saves() {
        let directory=tempfile::tempdir().unwrap();let root=directory.path();
        fs::create_dir(root.join("docs")).unwrap();
        let models=std::collections::BTreeMap::from([
            ("codex".into(),"codex-model".into()),("claude".into(),"claude-model".into()),("agy".into(),"agy-model".into())]);
        save_settings_with_cli_models(root,"docs","site","","codex","codex-model","mkdocs","{}",None,Some("cli"),None,None,Some(&models)).unwrap();
        assert_eq!(read_config(root).cli_models,models);
        save_settings(root,"docs","site","","claude","new-claude-model","mkdocs","{}",None,Some("cli"),None,None).unwrap();
        let saved=read_config(root);
        assert_eq!(saved.cli_models["codex"],"codex-model");
        assert_eq!(saved.cli_models["agy"],"agy-model");
        assert_eq!(saved.cli_models["claude"],"new-claude-model");
        save_settings(root,"docs","site","","claude","api-model","mkdocs","{}",None,Some("api"),Some("https://example.invalid"),None).unwrap();
        assert_eq!(read_config(root).cli_models,saved.cli_models);
        let before=fs::read(config_path(root)).unwrap();
        let invalid=std::collections::BTreeMap::from([("codex".into(),"bad\nmodel".into())]);
        assert!(save_settings_with_cli_models(root,"docs","site","","codex","","mkdocs","{}",None,Some("cli"),None,None,Some(&invalid)).is_err());
        assert_eq!(fs::read(config_path(root)).unwrap(),before);
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NavEntry {
    pub page: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub section: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct HtmlThemeStyle {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub preset: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub scheme: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub primary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub accent: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub background: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub surface: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub font: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub layout: String,
}

impl HtmlThemeStyle {
    pub fn is_empty(&self) -> bool {
        self.preset.is_empty()
            && self.scheme.is_empty()
            && self.primary.is_empty()
            && self.accent.is_empty()
            && self.background.is_empty()
            && self.surface.is_empty()
            && self.text.is_empty()
            && self.font.is_empty()
            && self.layout.is_empty()
    }
}

pub fn sanitize_hex_color(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        Some(trimmed.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn sanitize_html_theme_style(raw: &HtmlThemeStyle) -> Result<HtmlThemeStyle, String> {
    let preset = match raw.preset.trim() {
        "" | "clean-blue" | "forest" | "warm-paper" | "indigo-tech" | "slate-dark" | "midnight-dark" | "custom" => {
            raw.preset.trim().to_string()
        }
        other => return Err(format!("未対応のテーマプリセットです: {other}")),
    };
    let scheme = match raw.scheme.trim() {
        "" | "light" | "dark" => raw.scheme.trim().to_string(),
        other => return Err(format!("未対応の配色モードです: {other}")),
    };
    let font = match raw.font.trim() {
        "" | "sans" | "serif" | "mono" => raw.font.trim().to_string(),
        other => return Err(format!("未対応のフォント設定です: {other}")),
    };
    let layout = match raw.layout.trim() {
        "" | "standard" | "wide" | "compact" => raw.layout.trim().to_string(),
        other => return Err(format!("未対応のレイアウト設定です: {other}")),
    };
    let check_color = |label: &str, v: &str| -> Result<String, String> {
        let t = v.trim();
        if t.is_empty() {
            return Ok(String::new());
        }
        sanitize_hex_color(t).ok_or_else(|| format!("{label}は #RRGGBB 形式で指定してください。"))
    };
    Ok(HtmlThemeStyle {
        preset,
        scheme,
        primary: check_color("メインカラー", &raw.primary)?,
        accent: check_color("アクセントカラー", &raw.accent)?,
        background: check_color("背景色", &raw.background)?,
        surface: check_color("サイドバー背景色", &raw.surface)?,
        text: check_color("文字色", &raw.text)?,
        font,
        layout,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MkDocsConfig {
    pub site_name: String,
    pub theme: String,
    pub language: String,
    pub use_directory_urls: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nav: Vec<NavEntry>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub exclude_unused_assets: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_style: Option<HtmlThemeStyle>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub working_directory: String,
}

impl Default for MkDocsConfig {
    fn default() -> Self {
        Self {
            site_name: "マニュアル".to_string(),
            theme: "material".to_string(),
            language: "ja".to_string(),
            use_directory_urls: false,
            nav: Vec::new(),
            exclude_unused_assets: false,
            theme_style: None,
            working_directory: String::new(),
        }
    }
}

pub fn resolve_mkdocs_working_directory(root: &Path, value: &str) -> Result<Option<PathBuf>, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 8192 || trimmed.chars().any(char::is_control) {
        return Err("ワーキングフォルダのパスが不正です。".into());
    }
    let candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else {
        root.join(trimmed)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|_| format!("ワーキングフォルダが見つかりません: {trimmed}"))?;
    if !canonical.is_dir() {
        return Err(format!(
            "ワーキングフォルダにはフォルダーを指定してください: {trimmed}"
        ));
    }
    Ok(Some(canonical))
}

pub fn default_targets() -> Vec<String> {
    vec!["docs".to_string(), "README.md".to_string()]
}

pub fn default_connection_type() -> String {
    "cli".to_string()
}

pub fn default_assets() -> String {
    "docs/assets".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManualConfig {
    pub docs: String,
    pub output: String,
    #[serde(default = "default_targets")]
    pub targets: Vec<String>,
    pub format: String,
    pub agent: String,
    pub model: String,
    #[serde(default)]
    pub cli_models: std::collections::BTreeMap<String, String>,
    #[serde(default = "default_connection_type")]
    pub connection_type: String,
    #[serde(default)]
    pub endpoint_url: String,
    #[serde(default = "default_assets")]
    pub assets: String,
    pub mkdocs: MkDocsConfig,
}

impl Default for ManualConfig {
    fn default() -> Self {
        Self {
            docs: "docs".to_string(),
            output: "manual".to_string(),
            targets: default_targets(),
            format: "mkdocs".to_string(),
            agent: "codex".to_string(),
            model: "".to_string(),
            cli_models: Default::default(),
            connection_type: default_connection_type(),
            endpoint_url: String::new(),
            assets: default_assets(),
            mkdocs: MkDocsConfig::default(),
        }
    }
}

pub fn config_path(root: &Path) -> PathBuf {
    root.join("manual_setting.json")
}

pub fn has_config(root: &Path) -> bool {
    config_path(root).is_file()
}

pub fn read_config(root: &Path) -> ManualConfig {
    let setting_json = root.join("manual_setting.json");
    let legacy_json = root.join("manual").join("config.json");
    let path = if setting_json.is_file() {
        setting_json
    } else if legacy_json.is_file() {
        legacy_json
    } else {
        // Preserve an existing source tree with docs/ (even alongside standard repo
        // docs like README.md or CHANGELOG.md), while treating a flat document folder
        // containing its own manuscripts (or an empty folder) as the document root.
        let docs_dir = root.join("docs");
        let is_repo_meta_doc = |name: &str| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "readme.md"
                    | "changelog.md"
                    | "contributing.md"
                    | "license.md"
                    | "agents.md"
                    | "claude.md"
                    | "upstream.md"
                    | "security.md"
                    | "code_of_conduct.md"
            )
        };
        let docs_has_markdown = docs_dir.is_dir()
            && fs::read_dir(&docs_dir).ok().is_some_and(|entries| {
                entries.flatten().any(|entry| {
                    entry.path().is_file()
                        && entry
                            .path()
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                })
            });
        let has_custom_root_markdown = fs::read_dir(root).ok().is_some_and(|entries| {
            entries.flatten().any(|entry| {
                entry.path().is_file()
                    && entry
                        .path()
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                    && !entry
                        .file_name()
                        .to_str()
                        .is_some_and(is_repo_meta_doc)
            })
        });
        if docs_dir.is_dir() && (docs_has_markdown || !has_custom_root_markdown) {
            return ManualConfig::default();
        }
        return ManualConfig {
            docs: ".".into(),
            output: "site".into(),
            targets: vec![".".into()],
            assets: "assets".into(),
            ..ManualConfig::default()
        };
    };

    let content = match fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return ManualConfig::default(),
    };
    let value: serde_json::Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(_) => return ManualConfig::default(),
    };

    let mut config = ManualConfig::default();
    if let Some(d) = value.get("docs").and_then(|v| v.as_str()) {
        config.docs = d.to_string();
    }
    if let Some(o) = value.get("output").and_then(|v| v.as_str()) {
        config.output = o.to_string();
    }
    if let Some(arr) = value.get("targets").and_then(|v| v.as_array()) {
        let t_list: Vec<String> = arr
            .iter()
            .filter_map(|item| item.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect();
        if !t_list.is_empty() {
            config.targets = t_list;
        }
    } else {
        config.targets = vec![config.docs.clone(), "README.md".to_string()];
    }
    if let Some(f) = value.get("format").and_then(|v| v.as_str()) {
        config.format = f.to_string();
    }
    if let Some(a) = value.get("agent").and_then(|v| v.as_str()) {
        if ["codex", "claude", "gemini", "grok", "agy"].contains(&a) {
            config.agent = a.to_string();
        }
    }
    if let Some(m) = value.get("model").and_then(|v| v.as_str()) {
        config.model = m.to_string();
    }
    if let Some(models) = value.get("cli_models") {
        config.cli_models = serde_json::from_value(models.clone()).unwrap_or_default();
    }
    if let Some(mk) = value.get("mkdocs").and_then(|v| v.as_object()) {
        if let Some(sn) = mk.get("site_name").and_then(|v| v.as_str()) {
            config.mkdocs.site_name = sn.to_string();
        }
        if let Some(th) = mk.get("theme").and_then(|v| v.as_str()) {
            config.mkdocs.theme = th.to_string();
        }
        if let Some(lg) = mk.get("language").and_then(|v| v.as_str()) {
            config.mkdocs.language = lg.to_string();
        }
        if let Some(du) = mk.get("use_directory_urls").and_then(|v| v.as_bool()) {
            config.mkdocs.use_directory_urls = du;
        }
        if let Some(nav_val) = mk.get("nav") {
            if let Ok(parsed_nav) = serde_json::from_value::<Vec<NavEntry>>(nav_val.clone()) {
                config.mkdocs.nav = parsed_nav;
            }
        }
        if let Some(exclude) = mk.get("exclude_unused_assets").and_then(|v| v.as_bool()) {
            config.mkdocs.exclude_unused_assets = exclude;
        }
        if let Some(theme_val) = mk.get("theme_style") {
            if let Ok(parsed_style) = serde_json::from_value::<HtmlThemeStyle>(theme_val.clone()) {
                if let Ok(clean) = sanitize_html_theme_style(&parsed_style) {
                    if !clean.is_empty() {
                        config.mkdocs.theme_style = Some(clean);
                    }
                }
            }
        }
        if let Some(wd) = mk.get("working_directory").and_then(|v| v.as_str()) {
            config.mkdocs.working_directory = wd.trim().to_string();
        }
    }

    if let Some(ct) = value.get("connection_type").and_then(|v| v.as_str()) {
        if ["none", "cli", "local_llm", "api"].contains(&ct) {
            config.connection_type = ct.to_string();
        }
    }
    if let Some(ep) = value.get("endpoint_url").and_then(|v| v.as_str()) {
        config.endpoint_url = ep.to_string();
    }
    if let Some(a) = value.get("assets").and_then(|v| v.as_str()) {
        config.assets = a.to_string();
    } else {
        config.assets = format!("{}/assets", config.docs);
    }

    if config.connection_type == "cli" { config.cli_models.entry(config.agent.clone()).or_insert_with(||config.model.clone()); }
    config
}

/// Use the configured source asset directory, and link to it from the actual page.
pub fn asset_destination(
    root: &Path,
    page: &Path,
    filename: &str,
) -> Result<(PathBuf, String), String> {
    if Path::new(filename).components().count() != 1
        || !matches!(
            Path::new(filename).components().next(),
            Some(std::path::Component::Normal(_))
        )
    {
        return Err("画像のファイル名が不正です。".into());
    }
    let config = read_config(root);
    let folder = if config.assets.trim().is_empty() {
        format!("{}/assets", config.docs)
    } else {
        config.assets
    };
    let destination = project_path(
        root,
        &format!("{}/{filename}", folder.trim_end_matches('/')),
    )?;
    let page = project_page_path(root, page)?;
    let page = page.parent().ok_or("原稿の保存先が不正です。")?;
    let from: Vec<_> = page.components().collect();
    let to: Vec<_> = destination.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    if common == 0 {
        return Err("原稿と画像の保存先が一致しません。".into());
    }
    let raw_link = format!(
        "{}{}",
        "../".repeat(from.len() - common),
        to[common..]
            .iter()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/")
    );
    // Encode spaces and parentheses so CommonMark image links always parse cleanly.
    let link = raw_link
        .replace(' ', "%20")
        .replace('(', "%28")
        .replace(')', "%29");
    Ok((destination, link))
}

/// Normalize the project root alias before comparing page and asset paths.
pub(crate) fn project_page_path(root: &Path, page: &Path) -> Result<PathBuf, String> {
    let canonical = root.canonicalize().map_err(|e| e.to_string())?;
    let relative = page
        .strip_prefix(root)
        .or_else(|_| page.strip_prefix(&canonical))
        .map_err(|_| "原稿がプロジェクトの外を指しています。")?;
    project_path(root, &relative.to_string_lossy())
}

pub fn project_path(root: &Path, value: &str) -> Result<PathBuf, String> {
    let abs_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    if value.trim().is_empty()
        || Path::new(value)
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(format!("Manual path must stay inside the project: {value}"));
    }
    let target = root.join(value);
    let mut candidate = target.as_path();
    while candidate != root && candidate != abs_root.as_path() {
        if fs::symlink_metadata(candidate).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(format!("Manual path contains a symbolic link: {value}"));
        }
        let Some(parent) = candidate.parent() else { break };
        if parent == candidate {
            break;
        }
        candidate = parent;
    }
    let mut nearest = target.as_path();
    let mut missing = Vec::new();
    while !nearest.exists() {
        if fs::symlink_metadata(nearest).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(format!("Manual path contains a symbolic link: {value}"));
        }
        let name = nearest
            .file_name()
            .ok_or_else(|| format!("Invalid manual path: {value}"))?;
        missing.push(name.to_os_string());
        nearest = nearest
            .parent()
            .ok_or_else(|| format!("Invalid manual path: {value}"))?;
    }
    let mut abs_target = nearest.canonicalize().map_err(|e| e.to_string())?;
    for part in missing.iter().rev() {
        abs_target.push(part);
    }

    if !abs_target.starts_with(&abs_root) {
        return Err(format!("Manual path must stay inside the project: {value}"));
    }
    Ok(abs_target)
}

pub(crate) fn normalize_rel_path(value: &str) -> String {
    value
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string()
}

pub(crate) fn is_ignored_dir_name(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "venv" | "node_modules" | "target" | "dist" | "__pycache__"
        )
}

/// Resolve the normalized project-relative `config.output` path when it is safe
/// to skip during directory walks (non-empty, not `.`, and not equal to or an ancestor of `config.docs`).
pub(crate) fn skippable_output_rel(config: &ManualConfig) -> Option<String> {
    let out = normalize_rel_path(&config.output);
    if out.is_empty() || out == "." {
        return None;
    }
    let docs = normalize_rel_path(&config.docs);
    if !docs.is_empty() && docs != "." && (docs == out || docs.starts_with(&format!("{out}/"))) {
        return None;
    }
    Some(out)
}

pub(crate) fn is_skippable_output_path(root: &Path, path: &Path, output_rel: Option<&str>) -> bool {
    let Some(out_rel) = output_rel else {
        return false;
    };
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    let rel_norm = normalize_rel_path(&rel.to_string_lossy());
    rel_norm == out_rel || rel_norm.starts_with(&format!("{out_rel}/"))
}

pub(crate) fn should_keep_walk_entry(
    root: &Path,
    entry: &walkdir::DirEntry,
    output_rel: Option<&str>,
) -> bool {
    if is_skippable_output_path(root, entry.path(), output_rel) {
        return false;
    }
    if entry.depth() == 0 {
        return true;
    }
    if entry.file_type().is_dir() {
        let name = entry.file_name().to_string_lossy();
        if is_ignored_dir_name(&name) || crate::builder::is_published_site(entry.path()) {
            return false;
        }
    }
    true
}

pub(crate) fn read_brief(root: &Path) -> Option<String> {
    for rel in [".munin/brief.md", "manual/brief.md"] {
        let path = root.join(rel);
        if path.is_file() {
            if let Ok(content) = fs::read_to_string(path) {
                return Some(content);
            }
        }
    }
    None
}

pub fn save_settings(
    root: &Path,
    docs: &str,
    output: &str,
    brief: &str,
    agent: &str,
    model: &str,
    doc_format: &str,
    mkdocs_raw: &str,
    targets: Option<&[String]>,
    connection_type: Option<&str>,
    endpoint_url: Option<&str>,
    assets: Option<&str>,
) -> Result<ManualConfig, String> {
    save_settings_with_cli_models(root, docs, output, brief, agent, model, doc_format, mkdocs_raw, targets, connection_type, endpoint_url, assets, None)
}

pub fn save_settings_with_cli_models(
    root: &Path, docs: &str, output: &str, brief: &str, agent: &str, model: &str,
    doc_format: &str, mkdocs_raw: &str, targets: Option<&[String]>, connection_type: Option<&str>,
    endpoint_url: Option<&str>, assets: Option<&str>, cli_models: Option<&std::collections::BTreeMap<String,String>>,
) -> Result<ManualConfig, String> {
    let mut cli_models = cli_models.cloned().unwrap_or_else(||read_config(root).cli_models);
    for (agent, model) in &cli_models {
        if !["codex","claude","gemini","grok","agy"].contains(&agent.as_str()) || model.len()>120 || model.contains(['\n','\r','\0']) {
            return Err("AIごとのモデル設定が不正です。".into());
        }
    }
    if connection_type.unwrap_or("cli")=="cli" { cli_models.insert(agent.to_string(), model.trim().to_string()); }
    let docs_path = project_path(root, docs)?;
    let output_path = validate_output_path(root, docs, &docs_path, output)?;
    let final_brief = if brief.trim().is_empty() {
        read_brief(root).unwrap_or_else(|| DEFAULT_BRIEF.to_string())
    } else {
        brief.to_string()
    };
    let conn_type = connection_type.unwrap_or("cli");
    if !["none", "cli", "local_llm", "api"].contains(&conn_type) {
        return Err(format!("Unsupported AI connection type: {conn_type}"));
    }
    if conn_type == "cli" && !["codex", "claude", "gemini", "grok", "agy"].contains(&agent) {
        return Err(format!("Unsupported AI agent: {agent}"));
    }
    if model.len() > 120 || model.contains('\n') {
        return Err("Invalid model ID".to_string());
    }

    let mut mkdocs_cfg = read_config(root).mkdocs;
    if !mkdocs_raw.trim().is_empty() {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(mkdocs_raw) {
            if let Some(obj) = parsed.as_object() {
                if let Some(sn) = obj.get("site_name").and_then(|v| v.as_str()) {
                    mkdocs_cfg.site_name = sn.to_string();
                }
                if let Some(th) = obj.get("theme").and_then(|v| v.as_str()) {
                    mkdocs_cfg.theme = th.to_string();
                }
                if let Some(lg) = obj.get("language").and_then(|v| v.as_str()) {
                    mkdocs_cfg.language = lg.to_string();
                }
                if let Some(du) = obj.get("use_directory_urls").and_then(|v| v.as_bool()) {
                    mkdocs_cfg.use_directory_urls = du;
                }
                if let Some(nav_val) = obj.get("nav") {
                    if let Ok(parsed_nav) = serde_json::from_value::<Vec<NavEntry>>(nav_val.clone()) {
                        mkdocs_cfg.nav = parsed_nav;
                    }
                }
                if let Some(exclude) = obj.get("exclude_unused_assets").and_then(|v| v.as_bool()) {
                    mkdocs_cfg.exclude_unused_assets = exclude;
                }
                if let Some(theme_val) = obj.get("theme_style") {
                    if theme_val.is_null() {
                        mkdocs_cfg.theme_style = None;
                    } else if let Ok(parsed_style) = serde_json::from_value::<HtmlThemeStyle>(theme_val.clone()) {
                        let clean = sanitize_html_theme_style(&parsed_style)?;
                        mkdocs_cfg.theme_style = if clean.is_empty() { None } else { Some(clean) };
                    }
                }
                if let Some(wd) = obj.get("working_directory").and_then(|v| v.as_str()) {
                    let trimmed = wd.trim();
                    resolve_mkdocs_working_directory(root, trimmed)?;
                    mkdocs_cfg.working_directory = trimmed.to_string();
                }
            }
        }
    }

    let abs_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let rel_docs = docs_path
        .strip_prefix(&abs_root)
        .unwrap_or(&docs_path)
        .to_string_lossy()
        .replace('\\', "/");
    let rel_docs = if rel_docs.is_empty() { ".".to_string() } else { rel_docs };
    let rel_output = output_path
        .strip_prefix(&abs_root)
        .unwrap_or(&output_path)
        .to_string_lossy()
        .replace('\\', "/");

    let final_targets: Vec<String> = if let Some(t_list) = targets {
        let list: Vec<String> = t_list
            .iter()
            .map(|s| s.trim().replace('\\', "/"))
            .filter(|s| !s.is_empty())
            .collect();
        if list.is_empty() {
            vec![rel_docs.clone(), "README.md".to_string()]
        } else {
            list
        }
    } else {
        let current = read_config(root);
        if !current.targets.is_empty() {
            current
                .targets
                .into_iter()
                .map(|entry| {
                    if entry == current.docs {
                        rel_docs.clone()
                    } else {
                        entry.replace('\\', "/")
                    }
                })
                .collect()
        } else {
            vec![rel_docs.clone(), "README.md".to_string()]
        }
    };

    let rel_assets = if let Some(a) = assets.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        a.replace('\\', "/")
    } else if rel_docs == "." {
        "assets".to_string()
    } else {
        format!("{rel_docs}/assets")
    };

    let config = ManualConfig {
        docs: rel_docs,
        output: rel_output.clone(),
        targets: final_targets,
        format: doc_format.to_string(),
        agent: agent.to_string(),
        model: model.trim().to_string(),
        cli_models,
        connection_type: conn_type.to_string(),
        endpoint_url: endpoint_url.unwrap_or_default().trim().to_string(),
        assets: rel_assets,
        mkdocs: mkdocs_cfg,
    };

    let dest = config_path(root);
    let parent = dest.parent().ok_or("設定ファイルの保存先が不正です。")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let existing_file = if dest.is_file() {
        Some(dest.clone())
    } else {
        let legacy = root.join("manual/config.json");
        legacy.is_file().then_some(legacy)
    };
    let mut settings_map = match existing_file {
        Some(path) => match fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default(),
            Err(_) => serde_json::Map::new(),
        },
        None => serde_json::Map::new(),
    };
    let serialized = serde_json::to_value(&config).map_err(|e| e.to_string())?;
    if let serde_json::Value::Object(new_fields) = serialized {
        for (key, value) in new_fields {
            if key == "mkdocs" {
                if let (Some(serde_json::Value::Object(existing_mkdocs)), serde_json::Value::Object(new_mkdocs)) =
                    (settings_map.get_mut("mkdocs"), &value)
                {
                    for (mk_key, mk_val) in new_mkdocs {
                        existing_mkdocs.insert(mk_key.clone(), mk_val.clone());
                    }
                    if config.mkdocs.theme_style.is_none() {
                        existing_mkdocs.remove("theme_style");
                    }
                    if config.mkdocs.working_directory.is_empty() {
                        existing_mkdocs.remove("working_directory");
                    }
                } else {
                    settings_map.insert(key, value);
                }
            } else {
                settings_map.insert(key, value);
            }
        }
    }
    let mut json_bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(settings_map))
        .map_err(|e| e.to_string())?;
    json_bytes.push(b'\n');
    let mut temp_cfg = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    use std::io::Write as _;
    temp_cfg.write_all(&json_bytes).map_err(|e| e.to_string())?;
    temp_cfg.as_file().sync_all().map_err(|e| e.to_string())?;
    temp_cfg.persist(&dest).map_err(|e| e.to_string())?;

    let brief_path = root.join(".munin/brief.md");
    if let Some(brief_parent) = brief_path.parent() {
        fs::create_dir_all(brief_parent).map_err(|e| e.to_string())?;
        let mut temp_brief =
            tempfile::NamedTempFile::new_in(brief_parent).map_err(|e| e.to_string())?;
        temp_brief
            .write_all(format!("{}\n", final_brief.trim_end()).as_bytes())
            .map_err(|e| e.to_string())?;
        temp_brief.as_file().sync_all().map_err(|e| e.to_string())?;
        temp_brief.persist(&brief_path).map_err(|e| e.to_string())?;
    }

    Ok(config)
}

pub(crate) fn validate_output_path(root: &Path, docs: &str, docs_path: &Path, output: &str) -> Result<PathBuf, String> {
    let output_path = project_path(root, output)?;
    if docs_path.starts_with(&output_path)
        || (output_path.starts_with(docs_path) && docs.trim() != ".")
    {
        return Err("Template and output directories must be separate".into());
    }
    Ok(output_path)
}

#[cfg(test)]
pub(crate) fn save_html_output(root: &Path, output: &str, site_name: Option<&str>) -> Result<String, String> {
    save_html_output_with_options(root, output, site_name, None, None, None)
}

pub(crate) fn save_html_output_with_options(
    root: &Path,
    output: &str,
    site_name: Option<&str>,
    exclude_unused_assets: Option<bool>,
    theme_style: Option<&HtmlThemeStyle>,
    working_directory: Option<&str>,
) -> Result<String, String> {
    let site_name = site_name.map(str::trim);
    if site_name.is_some_and(|name| name.is_empty() || name.chars().any(char::is_control)) {
        return Err("サイト名を入力してください。".into());
    }
    let validated_theme = theme_style.map(sanitize_html_theme_style).transpose()?;
    let working_directory = working_directory.map(str::trim);
    if let Some(wd) = working_directory {
        resolve_mkdocs_working_directory(root, wd)?;
    }
    let config = read_config(root);
    let docs_path = project_path(root, &config.docs)?;
    let output_path = validate_output_path(root, &config.docs, &docs_path, output.trim())?;
    let assets = project_path(root, &config.assets)?;
    if assets.starts_with(&output_path) || (output_path.starts_with(&assets) && config.assets.trim() != ".") {
        return Err("画像保存先とHTML出力先は重ならない場所にしてください。".into());
    }
    if output_path.exists() && !output_path.is_dir() {
        return Err("HTML出力先にはフォルダーを指定してください。".into());
    }
    let abs_root = root.canonicalize().map_err(|error| error.to_string())?;
    let relative = output_path.strip_prefix(abs_root).map_err(|error| error.to_string())?
        .to_str().ok_or("HTML出力先の文字コードが不正です。")?.replace('\\', "/");
    let destination = config_path(root);
    let existing = if destination.is_file() { destination.clone() } else { root.join("manual/config.json") };
    let mut settings: serde_json::Value = match fs::read(existing) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound =>
            serde_json::to_value(&config).map_err(|error| error.to_string())?,
        Err(error) => return Err(error.to_string()),
    };
    let fields = settings.as_object_mut().ok_or("プロジェクト設定の形式が不正です。")?;
    fields.insert("output".into(), serde_json::json!(&relative));
    if site_name.is_some()
        || exclude_unused_assets.is_some()
        || validated_theme.is_some()
        || working_directory.is_some()
    {
        let mkdocs = fields
            .entry("mkdocs")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or("公開設定の形式が不正です。")?;
        if let Some(site_name) = site_name {
            mkdocs.insert("site_name".into(), serde_json::json!(site_name));
        }
        if let Some(exclude) = exclude_unused_assets {
            mkdocs.insert("exclude_unused_assets".into(), serde_json::json!(exclude));
        }
        if let Some(style) = validated_theme {
            if style.is_empty() {
                mkdocs.remove("theme_style");
            } else {
                mkdocs.insert("theme_style".into(), serde_json::to_value(&style).map_err(|e| e.to_string())?);
            }
        }
        if let Some(wd) = working_directory {
            if wd.is_empty() {
                mkdocs.remove("working_directory");
            } else {
                mkdocs.insert("working_directory".into(), serde_json::json!(wd));
            }
        }
    }
    let temporary = tempfile::NamedTempFile::new_in(root).map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(temporary.as_file(), &settings).map_err(|error| error.to_string())?;
    temporary.persist(destination).map_err(|error| error.to_string())?;
    Ok(relative)
}

pub(crate) fn save_publication_nav(
    root: &Path,
    nav: &[NavEntry],
    exclude_unused_assets: Option<bool>,
) -> Result<Vec<NavEntry>, String> {
    let mut normalized = Vec::with_capacity(nav.len());
    let mut seen = std::collections::BTreeSet::new();
    for entry in nav {
        let page = entry.page.trim().replace('\\', "/");
        if page.is_empty() || page.contains("..") || page.contains('\0') {
            return Err(format!("目次設定のページパスが不正です: {}", entry.page));
        }
        let title = entry.title.trim().to_string();
        let section = entry.section.trim().to_string();
        if title.chars().any(char::is_control) || section.chars().any(char::is_control) {
            return Err("目次タイトルまたはセクション名に制御文字は使えません。".into());
        }
        if seen.insert(page.clone()) {
            normalized.push(NavEntry {
                page,
                title,
                section,
                hidden: entry.hidden,
            });
        }
    }
    let config = read_config(root);
    let destination = config_path(root);
    let existing = if destination.is_file() { destination.clone() } else { root.join("manual/config.json") };
    let mut settings: serde_json::Value = match fs::read(existing) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound =>
            serde_json::to_value(&config).map_err(|error| error.to_string())?,
        Err(error) => return Err(error.to_string()),
    };
    let fields = settings.as_object_mut().ok_or("プロジェクト設定の形式が不正です。")?;
    let mkdocs = fields
        .entry("mkdocs")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("公開設定の形式が不正です。")?;
    if normalized.is_empty() {
        mkdocs.remove("nav");
    } else {
        mkdocs.insert("nav".into(), serde_json::to_value(&normalized).map_err(|e| e.to_string())?);
    }
    if let Some(exclude) = exclude_unused_assets {
        mkdocs.insert("exclude_unused_assets".into(), serde_json::json!(exclude));
    }
    let temporary = tempfile::NamedTempFile::new_in(root).map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(temporary.as_file(), &settings).map_err(|error| error.to_string())?;
    temporary.persist(destination).map_err(|error| error.to_string())?;
    Ok(normalized)
}

#[cfg(test)]
mod asset_tests {
    use super::*;

    #[test]
    fn saving_the_brief_keeps_the_configured_site_settings() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        fs::write(config_path(root), r#"{"docs":"docs","output":"site","mkdocs":{"site_name":"Markits マニュアル","theme":"mkdocs","language":"en","use_directory_urls":true}}"#).unwrap();
        crate::run(root, "save", &[("--brief", "Updated brief")]).unwrap();
        let settings = read_config(root).mkdocs;
        assert_eq!(settings.site_name, "Markits マニュアル");
        assert_eq!(settings.theme, "mkdocs");
        assert_eq!(settings.language, "en");
        assert!(settings.use_directory_urls);
    }

    #[test]
    fn html_settings_save_changes_site_name_without_replacing_other_mkdocs_settings() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let initial = serde_json::json!({"docs":"docs","output":"old","mkdocs":{"site_name":"Old","theme":"mkdocs","custom":true}});
        fs::write(config_path(root), initial.to_string()).unwrap();
        assert!(save_html_output(root, "new", Some("  ")).is_err());
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(config_path(root)).unwrap()).unwrap();
        assert_eq!(saved, initial);
        crate::run(root, "save-html-output", &[("--output", "new"), ("--json", r#"{"site_name":" MarkIts マニュアル "}"#)]).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(config_path(root)).unwrap()).unwrap();
        assert_eq!(saved, serde_json::json!({"docs":"docs","output":"new","mkdocs":{"site_name":"MarkIts マニュアル","theme":"mkdocs","custom":true}}));
    }

    #[test]
    fn root_manuscripts_use_a_visible_output_excluded_from_collection() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        fs::write(root.join("index.md"), "# Source").unwrap();
        fs::create_dir(root.join("site")).unwrap();
        fs::write(root.join("site/previous.md"), "# Previous output").unwrap();
        let config = read_config(root);
        assert_eq!(config.docs, ".");
        assert_eq!(config.output, "site");
        let sources = crate::task::collect_target_markdown_files(root, &config);
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].1.file_name().unwrap(), "index.md");
        assert_eq!(save_html_output(root, "public", None).unwrap(), "public");
        assert!(save_html_output(root, ".", None).is_err());
        assert!(save_html_output(root, "assets", None).is_err());
    }

    #[test]
    fn html_output_save_changes_only_the_output_and_rejects_unsafe_locations() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let original = serde_json::json!({"docs":"docs","output":"manual","extra":{"preserved":true}});
        fs::write(config_path(root), original.to_string()).unwrap();
        fs::write(root.join("a-file"), "").unwrap();
        assert!(save_html_output(root, "../outside", None).is_err());
        assert!(save_html_output(root, "docs/site", None).is_err());
        assert!(save_html_output(root, "a-file", None).is_err());
        assert_eq!(read_config(root).output, "manual");
        assert_eq!(save_html_output(root, "  publish/site  ", None).unwrap(), "publish/site");
        let absolute = root.canonicalize().unwrap().join("publish/site");
        assert_eq!(save_html_output(root, absolute.to_str().unwrap(), None).unwrap(), "publish/site");
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(config_path(root)).unwrap()).unwrap();
        assert_eq!(saved, serde_json::json!({"docs":"docs","output":"publish/site","extra":{"preserved":true}}));
        assert!(!root.join("publish").exists());
    }

    #[cfg(unix)]
    #[test]
    fn project_root_aliases_produce_local_links_without_allowing_escape() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(root.join("docs/sub")).unwrap();
        let alias = temp.path().join("alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        let canonical = root.canonicalize().unwrap();
        let page = alias.join("docs/sub/index.md");
        let (destination, link) = asset_destination(&alias, &page, "shot.png").unwrap();
        assert_eq!(destination, canonical.join("docs/assets/shot.png"));
        assert_eq!(link, "../assets/shot.png");
        assert_eq!(
            crate::quality::local_path(&alias, &page, "../b.md").unwrap(),
            canonical.join("docs/b.md")
        );
        assert!(crate::quality::local_path(&alias, &page, "../../../outside.md").is_err());
        assert!(asset_destination(&alias, &temp.path().join("outside.md"), "shot.png").is_err());
        std::os::unix::fs::symlink(temp.path(), root.join("escape")).unwrap();
        assert!(crate::quality::local_path(&alias, &page, "../../escape/outside.md").is_err());
    }

    #[test]
    fn asset_links_follow_configuration_and_page_location() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/sub")).unwrap();
        for (page, expected) in [
            ("README.md", "docs/assets/shot.png"),
            ("docs/sub/index.md", "../assets/shot.png"),
        ] {
            let (destination, link) =
                asset_destination(root.path(), &root.path().join(page), "shot.png").unwrap();
            assert_eq!(link, expected);
            assert_eq!(
                destination,
                root.path()
                    .canonicalize()
                    .unwrap()
                    .join("docs/assets/shot.png")
            );
        }
        fs::write(
            root.path().join("manual_setting.json"),
            r#"{"docs":"docs","assets":"media/shots"}"#,
        )
        .unwrap();
        let (destination, link) = asset_destination(
            root.path(),
            &root.path().join("docs/sub/index.md"),
            "shot.png",
        )
        .unwrap();
        assert_eq!(
            destination,
            root.path()
                .canonicalize()
                .unwrap()
                .join("media/shots/shot.png")
        );
        assert_eq!(link, "../../media/shots/shot.png");
        assert!(
            asset_destination(root.path(), &root.path().join("README.md"), "../shot.png").is_err()
        );
        let (_, encoded) = asset_destination(
            root.path(),
            &root.path().join("docs/sub/index.md"),
            "screen (1).png",
        )
        .unwrap();
        assert_eq!(encoded, "../../media/shots/screen%20%281%29.png");
    }

    #[test]
    fn default_config_prefers_docs_folder_when_readme_also_exists() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs")).unwrap();
        fs::write(root.path().join("README.md"), "# Repo").unwrap();
        fs::write(root.path().join("docs/guide.md"), "# Guide").unwrap();
        let cfg = read_config(root.path());
        assert_eq!(cfg.docs, "docs");
    }

    #[test]
    fn save_settings_preserves_unknown_top_level_and_mkdocs_keys() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs")).unwrap();
        fs::write(
            config_path(root.path()),
            r#"{"docs":"docs","output":"site","custom_flag":42,"extra":{"k":"v"},"mkdocs":{"site_name":"Old","custom_mkdocs":true}}"#,
        )
        .unwrap();
        save_settings(
            root.path(),
            "docs",
            "site",
            "Updated brief",
            "codex",
            "gpt-5",
            "mkdocs",
            "{}",
            None,
            Some("cli"),
            None,
            None,
        )
        .unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(config_path(root.path())).unwrap()).unwrap();
        assert_eq!(saved["custom_flag"], 42);
        assert_eq!(saved["extra"]["k"], "v");
        assert_eq!(saved["mkdocs"]["custom_mkdocs"], true);
        assert_eq!(saved["model"], "gpt-5");
    }
}
