//! Page templates (.munin/templates/*.md + built-in presets) for creating structured manuals.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::snippets::is_valid_snippet_id;
use crate::task::utc_now;

const TEMPLATES_REL_DIR: &str = ".munin/templates";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PageTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub content: String,
    pub builtin: bool,
    pub overridden: bool,
}

fn builtin_templates() -> Vec<PageTemplate> {
    vec![
        PageTemplate {
            id: "blank".into(),
            name: "白紙の原稿".into(),
            description: "見出しのみのシンプルなページ".into(),
            content: "# {{title}}\n\n".into(),
            builtin: true,
            overridden: false,
        },
        PageTemplate {
            id: "procedure".into(),
            name: "操作手順書".into(),
            description: "概要・前提条件・ステップ・結果を備えた標準手順書".into(),
            content: "# {{title}}\n\nこのページでは、対象機能の操作手順を説明します。\n\n## 前提条件\n\n- 必要な権限や事前設定を記載します。\n\n## 操作手順\n\n1. 画面を開きます。\n2. 必要な項目を入力して実行します。\n\n## 操作後の結果\n\n操作が完了すると、結果が反映されます。\n\n> [!TIP]\n> 関連する補足やショートカットがあればここに記載します。\n".into(),
            builtin: true,
            overridden: false,
        },
        PageTemplate {
            id: "faq".into(),
            name: "FAQ・よくある質問".into(),
            description: "Q&A形式の質問集テンプレート".into(),
            content: "# {{title}}\n\nよくある質問と回答をまとめています。\n\n## Q. ここに質問を記載します\n\n**A.** 結論を先に記載し、必要に応じて手順やリンクを補足します。\n\n## Q. 次の質問を記載します\n\n**A.** 回答を記載します。\n".into(),
            builtin: true,
            overridden: false,
        },
        PageTemplate {
            id: "troubleshooting".into(),
            name: "トラブルシューティング".into(),
            description: "症状・原因・対処法を整理する障害対応ページ".into(),
            content: "# {{title}}\n\n問題が発生した場合の確認項目と対処手順を説明します。\n\n## 症状\n\n- 表示されるエラーメッセージや現象を記載します。\n\n## 想定される原因\n\n- 原因1\n- 原因2\n\n## 対処手順\n\n1. 設定や環境を確認します。\n2. 復旧操作を実行します。\n\n> [!WARNING]\n> データ変更を伴う対処の場合は事前にバックアップを案内してください。\n".into(),
            builtin: true,
            overridden: false,
        },
        PageTemplate {
            id: "release-notes".into(),
            name: "リリースノート".into(),
            description: "更新日・新機能・改善・不具合修正をまとめる変更履歴".into(),
            content: "# {{title}}\n\n公開日: {{date}}\n\n## 新機能\n\n- \n\n## 改善\n\n- \n\n## 不具合修正\n\n- \n".into(),
            builtin: true,
            overridden: false,
        },
    ]
}

fn parse_template_meta(id: &str, raw: &str) -> (String, String, String) {
    let mut name = id.to_string();
    let mut description = String::new();
    let mut body_lines = Vec::new();
    let mut header_done = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if !header_done
            && trimmed.starts_with("<!--")
            && trimmed.ends_with("-->")
        {
            let inner = trimmed
                .trim_start_matches("<!--")
                .trim_end_matches("-->")
                .trim();
            if let Some(val) = inner.strip_prefix("name:") {
                let v = val.trim();
                if !v.is_empty() {
                    name = v.to_string();
                }
                continue;
            }
            if let Some(val) = inner.strip_prefix("description:") {
                description = val.trim().to_string();
                continue;
            }
        }
        if !trimmed.is_empty() {
            header_done = true;
        }
        if header_done || !body_lines.is_empty() {
            body_lines.push(line);
        }
    }
    let body = body_lines.join("\n");
    (name, description, body)
}

pub fn list_templates(root: &Path) -> Vec<PageTemplate> {
    let mut map: BTreeMap<String, PageTemplate> = BTreeMap::new();
    let order: Vec<String> = builtin_templates().iter().map(|t| t.id.clone()).collect();
    for tpl in builtin_templates() {
        map.insert(tpl.id.clone(), tpl);
    }

    let dir = root.join(TEMPLATES_REL_DIR);
    if let Ok(entries) = fs::read_dir(dir) {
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
            let (name, description, content) = parse_template_meta(stem, &raw);
            let is_builtin = map.get(stem).is_some_and(|t| t.builtin);
            map.insert(
                stem.to_string(),
                PageTemplate {
                    id: stem.to_string(),
                    name,
                    description,
                    content,
                    builtin: is_builtin,
                    overridden: is_builtin,
                },
            );
        }
    }

    let mut result = Vec::new();
    for id in order {
        if let Some(tpl) = map.remove(&id) {
            result.push(tpl);
        }
    }
    for (_, tpl) in map {
        result.push(tpl);
    }
    result
}

pub fn save_template(
    root: &Path,
    id: &str,
    name: &str,
    description: &str,
    content: &str,
) -> Result<PageTemplate, String> {
    let clean_id = id.trim();
    if !is_valid_snippet_id(clean_id) {
        return Err("テンプレートIDは半角英数字・ハイフン・アンダースコアのみ（最大64文字）で指定してください。".into());
    }
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("テンプレート名を入力してください。".into());
    }
    let dir = root.join(TEMPLATES_REL_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("テンプレートフォルダーを作成できません: {e}"))?;
    let clean_desc = description.trim();
    let stored = format!(
        "<!-- name: {clean_name} -->\n<!-- description: {clean_desc} -->\n{content}"
    );
    let path = dir.join(format!("{clean_id}.md"));
    fs::write(&path, stored).map_err(|e| format!("テンプレートを保存できません: {e}"))?;
    list_templates(root)
        .into_iter()
        .find(|t| t.id == clean_id)
        .ok_or_else(|| "保存したテンプレートを読み込めませんでした。".into())
}

pub fn delete_template(root: &Path, id: &str) -> Result<(), String> {
    let clean_id = id.trim();
    if !is_valid_snippet_id(clean_id) {
        return Err("不正なテンプレートIDです。".into());
    }
    let path = root.join(TEMPLATES_REL_DIR).join(format!("{clean_id}.md"));
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("テンプレートを削除できません: {e}"))?;
    }
    Ok(())
}

pub fn render_template(root: &Path, id: &str, title: &str) -> Result<String, String> {
    let tpl = list_templates(root)
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("テンプレート「{id}」が見つかりません。"))?;
    let clean_title = if title.trim().is_empty() {
        "新しいページ"
    } else {
        title.trim()
    };
    let date = utc_now().chars().take(10).collect::<String>();
    let rendered = tpl
        .content
        .replace("{{title}}", clean_title)
        .replace("{{date}}", &date);
    Ok(rendered)
}

pub fn rpc(root: &Path, action: &str, payload: &Value) -> Result<String, String> {
    match action {
        "templates-list" => Ok(json!({ "templates": list_templates(root) }).to_string()),
        "templates-save" => {
            let id = payload["id"].as_str().ok_or("テンプレートIDを指定してください。")?;
            let name = payload["name"].as_str().unwrap_or(id);
            let description = payload["description"].as_str().unwrap_or("");
            let content = payload["content"].as_str().unwrap_or("");
            let tpl = save_template(root, id, name, description, content)?;
            Ok(json!({ "template": tpl, "templates": list_templates(root) }).to_string())
        }
        "templates-delete" => {
            let id = payload["id"].as_str().ok_or("テンプレートIDを指定してください。")?;
            delete_template(root, id)?;
            Ok(json!({ "deleted": id, "templates": list_templates(root) }).to_string())
        }
        "templates-render" => {
            let id = payload["id"].as_str().unwrap_or("blank");
            let title = payload["title"].as_str().unwrap_or("");
            let content = render_template(root, id, title)?;
            Ok(json!({ "content": content }).to_string())
        }
        _ => Err(format!("Unsupported templates action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn lists_builtins_and_custom_templates_and_renders() {
        let dir = tempdir().unwrap();
        let builtins = list_templates(dir.path());
        assert!(builtins.iter().any(|t| t.id == "procedure" && t.builtin));

        save_template(
            dir.path(),
            "api-doc",
            "API仕様書",
            "エンドポイント仕様",
            "# {{title}}\n\n更新: {{date}}\n\n## エンドポイント\n",
        )
        .unwrap();
        let rendered = render_template(dir.path(), "api-doc", "ユーザーAPI").unwrap();
        assert!(rendered.starts_with("# ユーザーAPI\n"));
        assert!(!rendered.contains("{{date}}"));

        delete_template(dir.path(), "api-doc").unwrap();
        assert!(!list_templates(dir.path()).iter().any(|t| t.id == "api-doc"));
    }
}
