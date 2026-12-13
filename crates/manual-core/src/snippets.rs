//! Project-scoped reusable variables (.munin/variables.json) and Markdown snippets (.munin/snippets/*.md).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::task::get_code_block_ranges;

const VARIABLES_REL_PATH: &str = ".munin/variables.json";
const SNIPPETS_REL_DIR: &str = ".munin/snippets";
const MAX_INCLUDE_DEPTH: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VariableEntry {
    pub key: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct VariablesFile {
    #[serde(default)]
    variables: Vec<VariableEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnippetEntry {
    pub id: String,
    pub title: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExpandWarning {
    pub kind: String,
    pub name: String,
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct ExpandResult {
    pub content: String,
    pub warnings: Vec<ExpandWarning>,
}

pub fn is_valid_key(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
        && !trimmed.starts_with('.')
        && !trimmed.contains("..")
}

pub fn is_valid_snippet_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn load_variables(root: &Path) -> Vec<VariableEntry> {
    let path = root.join(VARIABLES_REL_PATH);
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<VariablesFile>(&raw) else {
        return Vec::new();
    };
    parsed
        .variables
        .into_iter()
        .filter(|item| is_valid_key(&item.key))
        .collect()
}

pub fn save_variables(root: &Path, variables: Vec<VariableEntry>) -> Result<Vec<VariableEntry>, String> {
    let mut seen = BTreeSet::new();
    let mut cleaned = Vec::new();
    for entry in variables {
        let key = entry.key.trim().to_string();
        if !is_valid_key(&key) {
            return Err(format!(
                "変数キー「{key}」は半角英数字・ハイフン・アンダースコア・ドットのみ（最大64文字）で指定してください。"
            ));
        }
        if !seen.insert(key.clone()) {
            return Err(format!("変数キー「{key}」が重複しています。"));
        }
        cleaned.push(VariableEntry {
            key,
            value: entry.value,
            description: entry.description.trim().to_string(),
        });
    }
    cleaned.sort_by(|a, b| a.key.cmp(&b.key));
    let path = root.join(VARIABLES_REL_PATH);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("設定フォルダーを作成できません: {e}"))?;
    }
    let payload = serde_json::to_string_pretty(&VariablesFile {
        variables: cleaned.clone(),
    })
    .map_err(|e| e.to_string())?;
    fs::write(&path, payload).map_err(|e| format!("変数ファイルを保存できません: {e}"))?;
    Ok(cleaned)
}

fn extract_snippet_title(id: &str, content: &str) -> String {
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("<!--")
            .and_then(|s| s.strip_suffix("-->"))
        {
            let inner = rest.trim();
            if let Some(title) = inner.strip_prefix("title:") {
                let t = title.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
        }
        if let Some(h) = trimmed.strip_prefix("# ") {
            let t = h.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
        if !trimmed.is_empty() {
            break;
        }
    }
    id.to_string()
}

fn strip_title_comment(content: &str) -> String {
    let mut lines = content.lines();
    if let Some(first) = lines.next() {
        let trimmed = first.trim();
        if trimmed.starts_with("<!--")
            && trimmed.ends_with("-->")
            && trimmed
                .trim_start_matches("<!--")
                .trim_end_matches("-->")
                .trim()
                .starts_with("title:")
        {
            return lines.collect::<Vec<_>>().join("\n").trim_start_matches('\n').to_string();
        }
    }
    content.to_string()
}

pub fn load_snippets(root: &Path) -> Vec<SnippetEntry> {
    let dir = root.join(SNIPPETS_REL_DIR);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_snippet_id(stem) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let title = extract_snippet_title(stem, &raw);
        items.push(SnippetEntry {
            id: stem.to_string(),
            title,
            content: raw,
        });
    }
    items.sort_by(|a, b| a.id.cmp(&b.id));
    items
}

pub fn save_snippet(root: &Path, id: &str, title: Option<&str>, content: &str) -> Result<SnippetEntry, String> {
    let clean_id = id.trim();
    if !is_valid_snippet_id(clean_id) {
        return Err("スニペットIDは半角英数字・ハイフン・アンダースコアのみ（最大64文字）で指定してください。".into());
    }
    let dir = root.join(SNIPPETS_REL_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("スニペットフォルダーを作成できません: {e}"))?;
    let body = strip_title_comment(content);
    let clean_title = title.map(str::trim).filter(|t| !t.is_empty());
    let stored = if let Some(t) = clean_title {
        format!("<!-- title: {t} -->\n{body}")
    } else {
        body
    };
    let path = dir.join(format!("{clean_id}.md"));
    fs::write(&path, &stored).map_err(|e| format!("スニペットを保存できません: {e}"))?;
    Ok(SnippetEntry {
        id: clean_id.to_string(),
        title: extract_snippet_title(clean_id, &stored),
        content: stored,
    })
}

pub fn delete_snippet(root: &Path, id: &str) -> Result<(), String> {
    let clean_id = id.trim();
    if !is_valid_snippet_id(clean_id) {
        return Err("不正なスニペットIDです。".into());
    }
    let path = root.join(SNIPPETS_REL_DIR).join(format!("{clean_id}.md"));
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("スニペットを削除できません: {e}"))?;
    }
    Ok(())
}

fn line_number_at(content: &str, byte_offset: usize) -> usize {
    content[..byte_offset.min(content.len())]
        .bytes()
        .filter(|b| *b == b'\n')
        .count()
        + 1
}

fn inline_code_ranges(line: &str, line_start: usize) -> Vec<std::ops::Range<usize>> {
    let mut ranges = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            let mut ticks = 0;
            while i < bytes.len() && bytes[i] == b'`' {
                ticks += 1;
                i += 1;
            }
            let mut found = None;
            let mut j = i;
            while j < bytes.len() {
                if bytes[j] == b'`' {
                    let close_start = j;
                    let mut close_ticks = 0;
                    while j < bytes.len() && bytes[j] == b'`' {
                        close_ticks += 1;
                        j += 1;
                    }
                    if close_ticks == ticks {
                        found = Some(j);
                        break;
                    }
                    let _ = close_start;
                } else {
                    j += 1;
                }
            }
            if let Some(end) = found {
                ranges.push((line_start + start)..(line_start + end));
                i = end;
            }
        } else {
            i += 1;
        }
    }
    ranges
}

fn protected_ranges(content: &str) -> Vec<std::ops::Range<usize>> {
    let mut ranges = get_code_block_ranges(content);
    let mut offset = 0usize;
    for segment in content.split_inclusive('\n') {
        ranges.extend(inline_code_ranges(segment, offset));
        offset += segment.len();
    }
    ranges
}

fn is_protected(pos: usize, ranges: &[std::ops::Range<usize>]) -> bool {
    ranges.iter().any(|r| pos >= r.start && pos < r.end)
}

fn expand_recursive(
    content: &str,
    vars: &BTreeMap<String, String>,
    snippets: &BTreeMap<String, String>,
    stack: &mut Vec<String>,
    warnings: &mut Vec<ExpandWarning>,
) -> String {
    static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\{\{\s*(var|include)\s*:\s*([a-zA-Z0-9_.-]+)\s*\}\}").unwrap()
    });
    if !content.contains("{{") {
        return content.to_string();
    }
    let protected = protected_ranges(content);
    let mut out = String::with_capacity(content.len());
    let mut last = 0usize;

    for cap in TOKEN_RE.captures_iter(content) {
        let Some(m) = cap.get(0) else { continue };
        if is_protected(m.start(), &protected) {
            continue;
        }
        out.push_str(&content[last..m.start()]);
        let kind = &cap[1];
        let name = &cap[2];
        let line = line_number_at(content, m.start());
        match kind {
            "var" => {
                if let Some(val) = vars.get(name) {
                    out.push_str(val);
                } else {
                    warnings.push(ExpandWarning {
                        kind: "undefined-variable".to_string(),
                        name: name.to_string(),
                        line,
                        message: format!("未定義の変数「{{{{var:{name}}}}}」が参照されています。"),
                    });
                    out.push_str(m.as_str());
                }
            }
            "include" => {
                if stack.iter().any(|s| s == name) {
                    warnings.push(ExpandWarning {
                        kind: "circular-snippet".to_string(),
                        name: name.to_string(),
                        line,
                        message: format!("スニペット「{name}」が循環参照しています。"),
                    });
                    out.push_str(m.as_str());
                } else if stack.len() >= MAX_INCLUDE_DEPTH {
                    warnings.push(ExpandWarning {
                        kind: "snippet-depth-limit".to_string(),
                        name: name.to_string(),
                        line,
                        message: format!(
                            "スニペット「{name}」のネスト深さが上限（{MAX_INCLUDE_DEPTH}）を超えています。"
                        ),
                    });
                    out.push_str(m.as_str());
                } else if let Some(body) = snippets.get(name) {
                    stack.push(name.to_string());
                    let expanded_body = expand_recursive(body, vars, snippets, stack, warnings);
                    stack.pop();
                    out.push_str(&expanded_body);
                } else {
                    warnings.push(ExpandWarning {
                        kind: "undefined-snippet".to_string(),
                        name: name.to_string(),
                        line,
                        message: format!(
                            "未定義のスニペット「{{{{include:{name}}}}}」が参照されています。"
                        ),
                    });
                    out.push_str(m.as_str());
                }
            }
            _ => out.push_str(m.as_str()),
        }
        last = m.end();
    }
    out.push_str(&content[last..]);
    out
}

pub fn expand_markdown(root: &Path, content: &str) -> ExpandResult {
    if !content.contains("{{") {
        return ExpandResult {
            content: content.to_string(),
            warnings: Vec::new(),
        };
    }
    let vars: BTreeMap<String, String> = load_variables(root)
        .into_iter()
        .map(|v| (v.key, v.value))
        .collect();
    let snippets: BTreeMap<String, String> = load_snippets(root)
        .into_iter()
        .map(|s| (s.id, strip_title_comment(&s.content)))
        .collect();
    let mut stack = Vec::new();
    let mut warnings = Vec::new();
    let expanded = expand_recursive(content, &vars, &snippets, &mut stack, &mut warnings);
    ExpandResult {
        content: expanded,
        warnings,
    }
}

pub fn list_payload(root: &Path) -> Value {
    json!({
        "variables": load_variables(root),
        "snippets": load_snippets(root),
    })
}

pub fn rpc(root: &Path, action: &str, payload: &Value) -> Result<String, String> {
    match action {
        "snippets-list" => Ok(list_payload(root).to_string()),
        "snippets-save-variables" => {
            let entries: Vec<VariableEntry> = serde_json::from_value(
                payload
                    .get("variables")
                    .cloned()
                    .unwrap_or_else(|| Value::Array(Vec::new())),
            )
            .map_err(|e| format!("変数データの形式が不正です: {e}"))?;
            let saved = save_variables(root, entries)?;
            Ok(json!({ "variables": saved }).to_string())
        }
        "snippets-save" => {
            let id = payload["id"].as_str().ok_or("スニペットIDを指定してください。")?;
            let title = payload["title"].as_str();
            let content = payload["content"].as_str().unwrap_or("");
            let entry = save_snippet(root, id, title, content)?;
            Ok(json!({ "snippet": entry, "snippets": load_snippets(root) }).to_string())
        }
        "snippets-delete" => {
            let id = payload["id"].as_str().ok_or("スニペットIDを指定してください。")?;
            delete_snippet(root, id)?;
            Ok(json!({ "deleted": id, "snippets": load_snippets(root) }).to_string())
        }
        "snippets-expand" => {
            let content = payload["content"].as_str().unwrap_or("");
            let result = expand_markdown(root, content);
            Ok(json!({
                "content": result.content,
                "warnings": result.warnings,
            })
            .to_string())
        }
        _ => Err(format!("Unsupported snippets action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn expands_variables_and_snippets_outside_code() {
        let dir = tempdir().unwrap();
        save_variables(
            dir.path(),
            vec![
                VariableEntry {
                    key: "product".into(),
                    value: "Munin Studio".into(),
                    description: "製品名".into(),
                },
                VariableEntry {
                    key: "version".into(),
                    value: "2.0".into(),
                    description: String::new(),
                },
            ],
        )
        .unwrap();
        save_snippet(
            dir.path(),
            "admin_note",
            Some("管理者注意"),
            "> [!NOTE]\n> {{var:product}} v{{var:version}} では管理者権限が必要です。",
        )
        .unwrap();

        let src = "ようこそ {{var:product}} へ。\n\n{{include:admin_note}}\n\nコード例: `{{var:product}}`\n\n```\n{{include:admin_note}}\n```\n";
        let res = expand_markdown(dir.path(), src);
        assert!(res.warnings.is_empty(), "warnings: {:?}", res.warnings);
        assert!(res.content.contains("ようこそ Munin Studio へ。"));
        assert!(res.content.contains("Munin Studio v2.0 では管理者権限が必要です。"));
        assert!(res.content.contains("`{{var:product}}`"));
        assert!(res.content.contains("```\n{{include:admin_note}}\n```"));
    }

    #[test]
    fn detects_undefined_and_circular_references() {
        let dir = tempdir().unwrap();
        save_snippet(dir.path(), "a", None, "A -> {{include:b}}").unwrap();
        save_snippet(dir.path(), "b", None, "B -> {{include:a}}").unwrap();
        let res = expand_markdown(dir.path(), "{{var:missing}}\n{{include:a}}\n{{include:nope}}");
        assert!(res.warnings.iter().any(|w| w.kind == "undefined-variable" && w.name == "missing"));
        assert!(res.warnings.iter().any(|w| w.kind == "circular-snippet" && w.name == "a"));
        assert!(res.warnings.iter().any(|w| w.kind == "undefined-snippet" && w.name == "nope"));
    }

    #[test]
    fn rejects_invalid_ids_and_keys() {
        let dir = tempdir().unwrap();
        assert!(save_snippet(dir.path(), "../evil", None, "x").is_err());
        assert!(save_variables(
            dir.path(),
            vec![VariableEntry {
                key: "../bad".into(),
                value: "1".into(),
                description: String::new()
            }]
        )
        .is_err());
    }
}
