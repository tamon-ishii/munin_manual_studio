//! Review-mode single-HTML UI snippet and JSON comment importer into inline ai-notes.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{normalize_rel_path, project_path, read_config};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewCommentItem {
    pub page: String,
    #[serde(default)]
    pub heading: String,
    #[serde(default)]
    pub quote: String,
    pub comment: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewExportPayload {
    #[serde(default)]
    pub reviewer: String,
    #[serde(default)]
    pub exported_at: String,
    #[serde(default)]
    pub comments: Vec<ReviewCommentItem>,
}

/// Self-contained offline review UI embedded into single-file HTML when review_mode is enabled.
pub fn review_ui_snippet() -> &'static str {
    r#"<style id="munin-review-style">
.munin-review-trigger{display:inline-flex;align-items:center;margin-left:8px;padding:2px 8px;font-size:12px;border-radius:999px;border:1px solid #cbd5e1;background:#fff;color:#334155;cursor:pointer;opacity:.75;vertical-align:middle}
.munin-review-trigger:hover{opacity:1;border-color:#2563eb;color:#1d4ed8;background:#eff6ff}
.munin-review-dock{position:fixed;right:18px;bottom:18px;z-index:9999;width:360px;max-width:calc(100vw - 36px);max-height:76vh;display:flex;flex-direction:column;background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.18);font-family:system-ui,-apple-system,sans-serif;font-size:13px}
.munin-review-dock.is-collapsed{width:auto;max-height:none}
.munin-review-dock.is-collapsed .munin-review-body{display:none}
.munin-review-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;background:#1e293b;color:#fff;border-radius:11px 11px 0 0}
.munin-review-dock.is-collapsed .munin-review-head{border-radius:11px}
.munin-review-body{padding:12px;overflow:auto;display:flex;flex-direction:column;gap:10px}
.munin-review-body input,.munin-review-body textarea{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font:inherit}
.munin-review-list{display:flex;flex-direction:column;gap:8px;max-height:280px;overflow:auto}
.munin-review-card{border:1px solid #e2e8f0;border-radius:8px;padding:8px;background:#f8fafc}
.munin-review-meta{font-size:11px;color:#475569;margin-bottom:4px;display:flex;justify-content:space-between;gap:6px}
.munin-review-actions{display:flex;gap:8px;flex-wrap:wrap}
.munin-review-btn{padding:6px 10px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;cursor:pointer;font-size:12px}
.munin-review-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
@media print{.munin-review-trigger,.munin-review-dock{display:none!important}}
</style>
<script id="munin-review-script">
(function(){
  var STORAGE_KEY = 'munin_review_comments_v1';
  var state = { reviewer: '', comments: [] };
  try { var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); if (saved && Array.isArray(saved.comments)) state = saved; } catch(_){}
  function persist(){ try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch(_){} }

  var dock = document.createElement('aside');
  dock.className = 'munin-review-dock';
  dock.innerHTML = '<div class="munin-review-head"><strong>レビューコメント (<span id="mr-count">0</span>)</strong><button type="button" class="munin-review-btn" id="mr-toggle">折りたたむ</button></div>'
    + '<div class="munin-review-body">'
    + '<label>レビューア名<input id="mr-reviewer" placeholder="例: 田中 (QA)" /></label>'
    + '<div id="mr-list" class="munin-review-list"></div>'
    + '<div class="munin-review-actions">'
    + '<button type="button" class="munin-review-btn primary" id="mr-export">レビューJSONを書き出す</button>'
    + '<button type="button" class="munin-review-btn" id="mr-clear">すべてクリア</button>'
    + '</div></div>';
  document.body.appendChild(dock);

  var reviewerInput = dock.querySelector('#mr-reviewer');
  var countEl = dock.querySelector('#mr-count');
  var listEl = dock.querySelector('#mr-list');
  var toggleBtn = dock.querySelector('#mr-toggle');
  reviewerInput.value = state.reviewer || '';
  reviewerInput.addEventListener('input', function(){ state.reviewer = reviewerInput.value; persist(); });
  toggleBtn.addEventListener('click', function(){
    var collapsed = dock.classList.toggle('is-collapsed');
    toggleBtn.textContent = collapsed ? '開く' : '折りたたむ';
  });

  function render(){
    countEl.textContent = String(state.comments.length);
    listEl.innerHTML = '';
    if (!state.comments.length) {
      listEl.innerHTML = '<p style="margin:0;color:#64748b">各見出しの「+ コメント」から指摘を追加できます。</p>';
      return;
    }
    state.comments.forEach(function(item, idx){
      var card = document.createElement('div');
      card.className = 'munin-review-card';
      var meta = document.createElement('div');
      meta.className = 'munin-review-meta';
      meta.textContent = (item.page || 'index.md') + (item.heading ? ' / ' + item.heading : '');
      var del = document.createElement('button');
      del.type = 'button'; del.className = 'munin-review-btn'; del.textContent = '削除';
      del.onclick = function(){ state.comments.splice(idx, 1); persist(); render(); };
      meta.appendChild(del);
      var body = document.createElement('div');
      body.textContent = item.comment;
      card.appendChild(meta); card.appendChild(body);
      listEl.appendChild(card);
    });
  }

  dock.querySelector('#mr-export').addEventListener('click', function(){
    var payload = {
      reviewer: state.reviewer.trim() || 'Reviewer',
      exported_at: new Date().toISOString(),
      comments: state.comments
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'munin-review-comments.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
  });
  dock.querySelector('#mr-clear').addEventListener('click', function(){
    if (!state.comments.length || confirm('入力済みのレビューコメントをすべて削除しますか？')) {
      state.comments = []; persist(); render();
    }
  });

  document.querySelectorAll('article[data-munin-page]').forEach(function(article){
    var page = article.getAttribute('data-munin-page') || '';
    article.querySelectorAll('h1, h2, h3').forEach(function(heading){
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'munin-review-trigger';
      btn.textContent = '+ コメント';
      btn.onclick = function(){
        var hText = (heading.textContent || '').replace(/\+\s*コメント$/, '').trim();
        var note = prompt('「' + hText + '」へのレビューコメントを入力してください:');
        if (!note || !note.trim()) return;
        state.comments.push({ page: page, heading: hText, quote: hText, comment: note.trim() });
        persist(); render();
        dock.classList.remove('is-collapsed');
        toggleBtn.textContent = '折りたたむ';
      };
      heading.appendChild(btn);
    });
  });
  render();
})();
</script>"#
}

fn resolve_target_page(root: &Path, raw_page: &str) -> Result<String, String> {
    let config = read_config(root);
    let clean = normalize_rel_path(raw_page);
    if clean.is_empty() {
        return Err("対象ページが空です。".into());
    }
    let docs = normalize_rel_path(&config.docs);
    if project_path(root, &clean).is_ok_and(|p| p.is_file()) {
        return Ok(clean);
    }
    if !docs.is_empty() && docs != "." {
        let with_docs = format!("{docs}/{clean}");
        if project_path(root, &with_docs).is_ok_and(|p| p.is_file()) {
            return Ok(with_docs);
        }
    }
    Err(format!("対象原稿が見つかりません: {raw_page}"))
}

fn sanitize_note_text(raw: &str) -> String {
    raw.replace("-->", "->")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn insert_comment_into_markdown(content: &str, reviewer: &str, item: &ReviewCommentItem) -> String {
    let note_body = sanitize_note_text(&item.comment);
    let who = sanitize_note_text(if reviewer.trim().is_empty() {
        "レビュー"
    } else {
        reviewer
    });
    let comment_line = format!("<!-- ai-note: [レビュー: {who}] {note_body} -->");
    if content.contains(&comment_line) {
        return content.to_string();
    }

    let heading_target = item.heading.trim();
    if !heading_target.is_empty() {
        let mut out = Vec::new();
        let mut inserted = false;
        for line in content.lines() {
            out.push(line.to_string());
            if !inserted {
                let trimmed = line.trim();
                if trimmed.starts_with('#') {
                    let text = trimmed.trim_start_matches('#').trim();
                    if text == heading_target {
                        out.push(comment_line.clone());
                        inserted = true;
                    }
                }
            }
        }
        if inserted {
            let mut joined = out.join("\n");
            if content.ends_with('\n') {
                joined.push('\n');
            }
            return joined;
        }
    }

    // Fallback: append at top after first H1 or beginning of file
    let mut lines: Vec<String> = content.lines().map(String::from).collect();
    if let Some(pos) = lines.iter().position(|l| l.trim().starts_with("# ")) {
        lines.insert(pos + 1, comment_line);
    } else {
        lines.insert(0, comment_line);
    }
    let mut joined = lines.join("\n");
    if content.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

pub fn import_comments(root: &Path, payload: &Value) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let parsed: ReviewExportPayload = serde_json::from_value(payload.clone())
        .map_err(|e| format!("レビューJSONの形式が不正です: {e}"))?;
    if parsed.comments.is_empty() {
        return Err("取り込むレビューコメントが0件です。".into());
    }

    let mut grouped: BTreeMap<String, Vec<ReviewCommentItem>> = BTreeMap::new();
    let mut skipped = Vec::new();

    for item in parsed.comments {
        if item.comment.trim().is_empty() {
            continue;
        }
        match resolve_target_page(root, &item.page) {
            Ok(rel) => grouped.entry(rel).or_default().push(item),
            Err(reason) => skipped.push(json!({
                "page": item.page,
                "heading": item.heading,
                "comment": item.comment,
                "reason": reason,
            })),
        }
    }

    let mut updated_pages = Vec::new();
    let mut inserted_count = 0usize;

    for (rel_page, items) in grouped {
        let _lock = crate::workflow::page_lock(root, &rel_page)?;
        let abs = project_path(root, &rel_page)?;
        let original = fs::read_to_string(&abs)
            .map_err(|e| format!("原稿を読み込めません ({rel_page}): {e}"))?;
        let mut next = original.clone();
        let mut added_here = 0usize;
        for item in &items {
            let after = insert_comment_into_markdown(&next, &parsed.reviewer, item);
            if after != next {
                next = after;
                added_here += 1;
            }
        }
        if next != original {
            let doc = crate::editor::read_raw(root, &rel_page)?;
            crate::editor::save(root, &rel_page, &next, Some(&doc.revision))?;
            updated_pages.push(json!({
                "page": rel_page,
                "inserted": added_here,
            }));
            inserted_count += added_here;
        }
    }

    Ok(json!({
        "reviewer": parsed.reviewer,
        "inserted_count": inserted_count,
        "updated_pages": updated_pages,
        "skipped": skipped,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn imports_review_comments_as_ai_notes_under_matching_headings() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(
            dir.path().join("docs/guide.md"),
            "# ガイド\n\n## インストール\n\n手順を書きます。\n",
        )
        .unwrap();

        let payload = json!({
            "reviewer": "佐藤QA",
            "comments": [
                {
                    "page": "guide.md",
                    "heading": "インストール",
                    "comment": "Windows 11 の前提を追記してください。"
                },
                {
                    "page": "missing.md",
                    "heading": "",
                    "comment": "存在しないページ"
                }
            ]
        });

        let res = import_comments(dir.path(), &payload).unwrap();
        assert_eq!(res["inserted_count"], 1);
        assert_eq!(res["skipped"].as_array().unwrap().len(), 1);
        let updated = fs::read_to_string(dir.path().join("docs/guide.md")).unwrap();
        assert!(updated.contains("<!-- ai-note: [レビュー: 佐藤QA] Windows 11 の前提を追記してください。 -->"));
    }
}
