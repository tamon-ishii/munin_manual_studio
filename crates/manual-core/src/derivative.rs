//! Derivative document generation (FAQ, release notes, quickstart) and differential translation sync.
use crate::{
    config::{normalize_rel_path, project_path, read_config},
    glossary,
};
use regex::Regex;
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command, sync::LazyLock};

fn resolve_page_rel(root: &Path, page: &str) -> String {
    let config = read_config(root);
    let clean = normalize_rel_path(page);
    let docs = normalize_rel_path(&config.docs);
    if project_path(root, &clean).is_ok_and(|p| p.is_file()) || docs.is_empty() || docs == "." {
        clean
    } else {
        format!("{docs}/{clean}")
    }
}

fn relative_from_dir(from_dir_rel: &str, target_rel: &str) -> String {
    let from_clean = normalize_rel_path(from_dir_rel);
    let to_clean = normalize_rel_path(target_rel);
    let from_parts: Vec<_> = if from_clean.is_empty() || from_clean == "." {
        Vec::new()
    } else {
        Path::new(&from_clean).components().collect()
    };
    let to_parts: Vec<_> = Path::new(&to_clean).components().collect();
    let common = from_parts
        .iter()
        .zip(&to_parts)
        .take_while(|(a, b)| a == b)
        .count();
    let mut parts: Vec<String> = vec!["..".into(); from_parts.len() - common];
    for comp in &to_parts[common..] {
        parts.push(comp.as_os_str().to_string_lossy().into_owned());
    }
    if parts.is_empty() {
        to_clean.replace(' ', "%20")
    } else {
        parts.join("/").replace(' ', "%20")
    }
}

fn extract_alerts(content: &str) -> Vec<(String, String)> {
    static ALERT_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*\n((?:>.*\n?)+)").unwrap()
    });
    let mut items = Vec::new();
    for cap in ALERT_RE.captures_iter(content) {
        let kind = cap[1].to_string();
        let body: String = cap[2]
            .lines()
            .map(|l| l.trim_start_matches('>').trim())
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if !body.is_empty() {
            items.push((kind, body));
        }
    }
    items
}

fn extract_headings_and_steps(content: &str) -> (String, Vec<String>, Vec<String>) {
    static STEP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\d+\.\s+(.+)$").unwrap());
    let mut title = String::new();
    let mut headings = Vec::new();
    let mut steps = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(h1) = trimmed.strip_prefix("# ") {
            if title.is_empty() {
                title = h1.trim().to_string();
            }
        } else if let Some(h2) = trimmed.strip_prefix("## ") {
            headings.push(h2.trim().to_string());
        } else if let Some(cap) = STEP_RE.captures(trimmed) {
            steps.push(cap[1].trim().to_string());
        }
    }
    (title, headings, steps)
}

/// Generate a deterministic or AI-refined derivative manual draft from selected pages.
pub fn generate_derivative(
    root: &Path,
    kind: &str,
    pages: &[String],
    use_ai: bool,
) -> Result<Value, String> {
    if pages.is_empty() {
        return Err("対象となる原稿を1件以上選んでください。".into());
    }
    if !matches!(kind, "faq" | "release-notes" | "quickstart") {
        return Err(format!("未対応の派生種別です: {kind}（faq / release-notes / quickstart）"));
    }

    let config = read_config(root);
    let docs_dir = normalize_rel_path(&config.docs);
    let mut source_blocks = Vec::new();
    let mut markdown = String::new();

    match kind {
        "faq" => markdown.push_str("# FAQ・よくある質問とトラブルシューティング\n\n"),
        "release-notes" => markdown.push_str("# リリースノート要点\n\n"),
        "quickstart" => markdown.push_str("# クイックスタートガイド\n\n"),
        _ => unreachable!(),
    }

    for raw_page in pages {
        let rel = resolve_page_rel(root, raw_page);
        let link_rel = relative_from_dir(&docs_dir, &rel);
        let path = project_path(root, &rel)?;
        let content = fs::read_to_string(&path)
            .map_err(|e| format!("原稿を読み込めません ({rel}): {e}"))?;
        let (title, headings, steps) = extract_headings_and_steps(&content);
        let alerts = extract_alerts(&content);
        let label = if title.is_empty() { rel.clone() } else { title };
        source_blocks.push(json!({
            "page": rel,
            "link": link_rel,
            "title": label,
            "headings": headings,
            "alerts": alerts,
            "excerpt": content.chars().take(2500).collect::<String>()
        }));

        match kind {
            "faq" => {
                markdown.push_str(&format!("## {label} に関する質問\n\n"));
                if !alerts.is_empty() {
                    for (alert_kind, body) in &alerts {
                        markdown.push_str(&format!(
                            "### Q. [{alert_kind}] {label} で注意すべき点はありますか？\n\n{body}\n\n"
                        ));
                    }
                } else if !headings.is_empty() {
                    for h in headings.iter().take(4) {
                        markdown.push_str(&format!(
                            "### Q. {h} はどのように行いますか？\n\n詳細は [{label}]({link_rel}) を参照してください。\n\n"
                        ));
                    }
                } else {
                    markdown.push_str(&format!(
                        "### Q. {label} の使い方は？\n\n[{label}]({link_rel}) の手順を参照してください。\n\n"
                    ));
                }
            }
            "release-notes" => {
                markdown.push_str(&format!("## {label}\n\n"));
                if headings.is_empty() {
                    markdown.push_str(&format!("- `{rel}` のドキュメントを更新しました。\n\n"));
                } else {
                    for h in headings.iter().take(6) {
                        markdown.push_str(&format!("- **{h}**（参照: `{rel}`）\n"));
                    }
                    markdown.push('\n');
                }
            }
            "quickstart" => {
                markdown.push_str(&format!("## {label}\n\n"));
                if steps.is_empty() {
                    for (i, h) in headings.iter().take(5).enumerate() {
                        markdown.push_str(&format!("{}. **{h}** を確認します。\n", i + 1));
                    }
                    if headings.is_empty() {
                        markdown.push_str(&format!("1. [{label}]({link_rel}) の内容を確認します。\n"));
                    }
                } else {
                    for (i, s) in steps.iter().take(6).enumerate() {
                        markdown.push_str(&format!("{}. {s}\n", i + 1));
                    }
                }
                markdown.push('\n');
            }
            _ => unreachable!(),
        }
    }

    let mut ai_refined = false;
    if use_ai {
        let config = read_config(root);
        if config.connection_type != "none" {
            let glossary_hint = glossary::prompt_section(root, &markdown);
            let prompt = format!(
                "Generate a concise, accurate Japanese {kind} Markdown document based ONLY on the supplied source pages. Do not invent product features. Return only the Markdown in the content field.\n{glossary_hint}\nInput JSON: {}",
                json!({ "kind": kind, "baseline": markdown, "sources": source_blocks })
            );
            let schema = json!({
                "type": "object",
                "properties": { "content": { "type": "string" } },
                "required": ["content"],
                "additionalProperties": false
            });
            if let Ok(answer) =
                crate::agent::agent_json(root, &prompt, &schema, &config.agent, &config.model)
            {
                if let Some(polished) = answer["content"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 200_000)
                {
                    markdown = format!("{polished}\n");
                    ai_refined = true;
                }
            }
        }
    }

    let suggested_filename = match kind {
        "faq" => "faq.md",
        "release-notes" => "release-notes.md",
        "quickstart" => "quickstart.md",
        _ => "derived.md",
    };

    Ok(json!({
        "kind": kind,
        "suggested_page": suggested_filename,
        "source_pages": pages,
        "markdown": markdown,
        "ai_refined": ai_refined
    }))
}

fn split_sections(content: &str) -> Vec<(String, String)> {
    let mut sections = Vec::new();
    let mut current_heading = "(冒頭)".to_string();
    let mut current_body = String::new();
    for line in content.lines() {
        if line.starts_with("## ") || line.starts_with("# ") {
            if !current_body.trim().is_empty() || current_heading != "(冒頭)" {
                sections.push((current_heading, current_body.trim().to_string()));
            }
            current_heading = line.trim().to_string();
            current_body = String::new();
        } else {
            current_body.push_str(line);
            current_body.push('\n');
        }
    }
    if !current_body.trim().is_empty() || !sections.is_empty() {
        sections.push((current_heading, current_body.trim().to_string()));
    }
    sections
}

/// Extract differential changes from a source-language page to synchronize a target translation page.
pub fn translation_diff_plan(
    root: &Path,
    source_page: &str,
    target_page: &str,
    base_ref: Option<&str>,
    target_language: Option<&str>,
    use_ai: bool,
) -> Result<Value, String> {
    let src_rel = resolve_page_rel(root, source_page);
    let dst_rel = resolve_page_rel(root, target_page);
    let src_path = project_path(root, &src_rel)?;
    let dst_path = project_path(root, &dst_rel)?;

    let src_content = fs::read_to_string(&src_path)
        .map_err(|e| format!("基準言語の原稿を読み込めません ({src_rel}): {e}"))?;
    let dst_content = fs::read_to_string(&dst_path).unwrap_or_default();
    let base = base_ref.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("HEAD~1");
    let lang = target_language
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("English");

    let git_bin = crate::agent::which_binary("git")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "git".to_string());
    let mut git_cmd = Command::new(git_bin);
    crate::platform::no_window(&mut git_cmd);
    let git_diff = git_cmd
        .args(["-c", "core.quotepath=false", "diff", "-U2", base, "--", &src_rel])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();

    let src_sections = split_sections(&src_content);
    let dst_sections = split_sections(&dst_content);

    let mut changed_headings = Vec::new();
    if !git_diff.is_empty() {
        for (heading, body) in &src_sections {
            let key = heading.trim_start_matches('#').trim();
            if (!key.is_empty() && git_diff.contains(key))
                || body
                    .lines()
                    .any(|l| !l.trim().is_empty() && git_diff.contains(&format!("+{}", l)))
            {
                changed_headings.push(heading.clone());
            }
        }
    }

    let prompt = format!(
        "基準言語原稿 `{src_rel}` の変更差分だけを翻訳先 `{dst_rel}`（言語: {lang}）へ反映してください。\n\
         全文を再翻訳せず、変更された箇所だけを対応付けて既存の翻訳表現・リンク・画像パスを維持してください。\n\
         反映時は直接上書きせず MCP の `preview-edit` を使用してください。\n\n\
         基準差分 (`git diff {base} -- {src_rel}`):\n```diff\n{}\n```",
        if git_diff.trim().is_empty() {
            "(Git差分なし：セクション構成を比較して不足箇所を同期してください)".to_string()
        } else {
            git_diff.chars().take(6000).collect::<String>()
        }
    );

    let mut proposed_after: Option<String> = None;
    if use_ai {
        let config = read_config(root);
        if config.connection_type != "none" && !dst_content.trim().is_empty() {
            let ai_prompt = format!(
                "Update ONLY the sections of target_content corresponding to the diff in source_diff, translating into {lang}. Keep untouched sections verbatim. Preserve Markdown links, images, and code blocks. Return the complete updated target Markdown in the content field.\nInput JSON: {}",
                json!({
                    "source_page": src_rel,
                    "target_page": dst_rel,
                    "target_language": lang,
                    "source_diff": git_diff,
                    "source_content": src_content,
                    "target_content": dst_content
                })
            );
            let schema = json!({
                "type": "object",
                "properties": { "content": { "type": "string" } },
                "required": ["content"],
                "additionalProperties": false
            });
            if let Ok(answer) =
                crate::agent::agent_json(root, &ai_prompt, &schema, &config.agent, &config.model)
            {
                if let Some(updated) = answer["content"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= 250_000)
                {
                    proposed_after = Some(updated.to_string());
                }
            }
        }
    }

    Ok(json!({
        "source_page": src_rel,
        "target_page": dst_rel,
        "target_language": lang,
        "base_ref": base,
        "has_git_diff": !git_diff.trim().is_empty(),
        "git_diff": git_diff,
        "changed_headings": changed_headings,
        "source_section_count": src_sections.len(),
        "target_section_count": dst_sections.len(),
        "target_before": dst_content,
        "proposed_after": proposed_after,
        "handoff_prompt": prompt
    }))
}

const TRANSLATION_STATE_REL: &str = ".munin/translation-state.json";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
struct TranslationStateEntry {
    source_page: String,
    source_sha256: String,
    updated_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
struct TranslationStateFile {
    #[serde(default)]
    entries: std::collections::BTreeMap<String, TranslationStateEntry>,
}

fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn load_translation_state(root: &Path) -> TranslationStateFile {
    let path = root.join(TRANSLATION_STATE_REL);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_translation_state(root: &Path, state: &TranslationStateFile) -> Result<(), String> {
    let path = root.join(TRANSLATION_STATE_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("設定フォルダーを作成できません: {e}"))?;
    }
    let payload = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(path, payload).map_err(|e| format!("翻訳状態を保存できません: {e}"))
}

pub fn translation_dashboard(root: &Path, target_prefix: &str) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let prefix = normalize_rel_path(target_prefix);
    if prefix.is_empty() || prefix == "." || prefix.contains("..") {
        return Err("翻訳先フォルダー名（例: en, zh）を指定してください。".into());
    }
    let prefix_slash = format!("{prefix}/");
    let config = read_config(root);
    let docs_norm = normalize_rel_path(&config.docs);
    let docs_prefix = if docs_norm.is_empty() || docs_norm == "." {
        String::new()
    } else {
        format!("{docs_norm}/")
    };

    let files = crate::task::collect_target_markdown_files(root, &config);
    let state = load_translation_state(root);

    let mut source_pages = Vec::new();
    let mut all_rel_paths = std::collections::BTreeMap::new();
    for (page, path) in files {
        let norm = normalize_rel_path(&page);
        let rel = if !docs_prefix.is_empty() && norm.starts_with(&docs_prefix) {
            norm[docs_prefix.len()..].to_string()
        } else {
            norm
        };
        all_rel_paths.insert(rel.clone(), path.clone());
        if !rel.starts_with(&prefix_slash) {
            source_pages.push((rel, path));
        }
    }

    let mut items = Vec::new();
    let mut up_to_date = 0usize;
    let mut stale = 0usize;
    let mut untranslated = 0usize;

    for (src_rel, src_path) in source_pages {
        let target_rel = format!("{prefix_slash}{src_rel}");
        let src_content = fs::read_to_string(&src_path).unwrap_or_default();
        let src_hash = sha256_hex(&src_content);
        let src_mtime = fs::metadata(&src_path).ok().and_then(|m| m.modified().ok());

        let (status, target_exists) = if let Some(dst_path) = all_rel_paths.get(&target_rel) {
            if let Some(entry) = state.entries.get(&target_rel) {
                if entry.source_sha256 == src_hash {
                    up_to_date += 1;
                    ("up_to_date", true)
                } else {
                    stale += 1;
                    ("stale", true)
                }
            } else {
                let dst_mtime = fs::metadata(dst_path).ok().and_then(|m| m.modified().ok());
                if src_mtime.is_some() && dst_mtime.is_some() && src_mtime > dst_mtime {
                    stale += 1;
                    ("stale", true)
                } else {
                    up_to_date += 1;
                    ("up_to_date", true)
                }
            }
        } else {
            untranslated += 1;
            ("untranslated", false)
        };

        items.push(json!({
            "source_page": src_rel,
            "target_page": target_rel,
            "status": status,
            "target_exists": target_exists,
        }));
    }

    let total = items.len();
    let coverage_percent = if total == 0 {
        100
    } else {
        ((up_to_date + stale) * 100) / total
    };

    Ok(json!({
        "target_prefix": prefix,
        "total": total,
        "up_to_date": up_to_date,
        "stale": stale,
        "untranslated": untranslated,
        "coverage_percent": coverage_percent,
        "items": items,
    }))
}

pub fn translation_save(
    root: &Path,
    source_page: &str,
    target_page: &str,
    content: &str,
) -> Result<Value, String> {
    let src_rel = resolve_page_rel(root, source_page);
    let src_abs = project_path(root, &src_rel)?;
    let src_content = fs::read_to_string(&src_abs)
        .map_err(|e| format!("原文を読み込めません ({src_rel}): {e}"))?;
    let src_hash = sha256_hex(&src_content);

    let config = read_config(root);
    let docs_norm = normalize_rel_path(&config.docs);
    let docs_prefix = if docs_norm.is_empty() || docs_norm == "." {
        String::new()
    } else {
        format!("{docs_norm}/")
    };
    let clean_target = normalize_rel_path(target_page);
    let editor_target = if !docs_prefix.is_empty() && clean_target.starts_with(&docs_prefix) {
        clean_target[docs_prefix.len()..].to_string()
    } else {
        clean_target.clone()
    };

    let _lock = crate::workflow::page_lock(root, &editor_target)?;
    let existing_rev = crate::editor::read_raw(root, &editor_target)
        .ok()
        .map(|d| d.revision);
    let saved = crate::editor::save(root, &editor_target, content, existing_rev.as_deref())?;

    let mut state = load_translation_state(root);
    state.entries.insert(
        editor_target.clone(),
        TranslationStateEntry {
            source_page: src_rel,
            source_sha256: src_hash,
            updated_at: crate::task::utc_now(),
        },
    );
    save_translation_state(root, &state)?;

    Ok(json!({
        "saved": true,
        "target_page": saved.page,
        "revision": saved.revision,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_faq_and_quickstart_derivatives() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs")).unwrap();
        fs::write(
            root.path().join("docs/setup.md"),
            "# 初期設定\n\n## インストール\n1. アプリを起動します。\n2. フォルダーを開きます。\n\n> [!WARNING]\n> APIキーは外部へ共有しないでください。\n",
        )
        .unwrap();

        let faq = generate_derivative(root.path(), "faq", &["docs/setup.md".into()], false).unwrap();
        assert_eq!(faq["suggested_page"], "faq.md");
        assert!(faq["markdown"].as_str().unwrap().contains("APIキーは外部へ共有しないでください"));

        let quick = generate_derivative(root.path(), "quickstart", &["docs/setup.md".into()], false).unwrap();
        assert_eq!(quick["suggested_page"], "quickstart.md");
        assert!(quick["markdown"].as_str().unwrap().contains("1. アプリを起動します。"));
    }

    #[test]
    fn derivative_links_are_relative_to_docs_directory() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/sub")).unwrap();
        fs::write(root.path().join("docs/setup.md"), "# Setup\n\n## Steps\nBody\n").unwrap();
        fs::write(root.path().join("docs/sub/nested.md"), "# Nested\n\nBody\n").unwrap();
        fs::write(root.path().join("README.md"), "# Root Readme\n\nOverview\n").unwrap();

        let faq = generate_derivative(
            root.path(),
            "faq",
            &[
                "docs/setup.md".into(),
                "docs/sub/nested.md".into(),
                "README.md".into(),
            ],
            false,
        )
        .unwrap();
        let md = faq["markdown"].as_str().unwrap();
        assert!(md.contains("[Setup](setup.md)"), "{md}");
        assert!(!md.contains("(docs/setup.md)"), "{md}");
        assert!(md.contains("[Nested](sub/nested.md)"), "{md}");
        assert!(md.contains("[Root Readme](../README.md)"), "{md}");
    }

    #[test]
    fn extracts_git_diff_for_differential_translation_sync() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/ja")).unwrap();
        fs::create_dir_all(root.path().join("docs/en")).unwrap();

        let git = |args: &[&str]| {
            assert!(Command::new("git")
                .args(args)
                .current_dir(root.path())
                .status()
                .unwrap()
                .success());
        };
        git(&["init"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Tester"]);
        fs::write(root.path().join("docs/ja/guide.md"), "# ガイド\n\n## 保存\nCtrl+Sで保存します。\n").unwrap();
        fs::write(root.path().join("docs/en/guide.md"), "# Guide\n\n## Save\nPress Ctrl+S to save.\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "initial"]);

        fs::write(
            root.path().join("docs/ja/guide.md"),
            "# ガイド\n\n## 保存\nCtrl+Sまたは自動保存で保存します。\n",
        )
        .unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "mention autosave"]);

        let plan = translation_diff_plan(
            root.path(),
            "docs/ja/guide.md",
            "docs/en/guide.md",
            Some("HEAD~1"),
            Some("English"),
            false,
        )
        .unwrap();
        assert_eq!(plan["has_git_diff"], true);
        assert!(plan["git_diff"].as_str().unwrap().contains("自動保存"));
        assert!(plan["changed_headings"]
            .as_array()
            .unwrap()
            .contains(&json!("## 保存")));
    }
}
