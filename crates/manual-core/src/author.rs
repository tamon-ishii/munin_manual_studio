use base64::Engine;
use image::GenericImageView;
use regex::Regex;
use serde_json::json;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use tempfile::tempdir;

use super::agent::log_progress;
use super::builder::build;
use super::config::{project_path, read_config, DEFAULT_BRIEF};
use super::task::{
    collect_markdown_files, find_task, parse_page_tags, save_answer, update_task_in_docs,
    utc_now,
};

pub fn draft(root: &Path) -> Result<(), String> {
    log_progress(root, "既存の原稿を確認し、下書きの準備をしています");
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    let generated = root.join("manual").join("ai");
    let output = project_path(root, &config.output)?;

    if templates.is_dir() {
        let existing = collect_markdown_files(&templates);
        if !existing.is_empty() {
            let backup_dir = root
                .join("manual")
                .join(".backup")
                .join(utc_now().replace(':', "-"));
            fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
            for old_file in existing {
                let rel = old_file.strip_prefix(&templates).unwrap_or(&old_file);
                let dest = backup_dir.join(rel);
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::copy(&old_file, &dest);
            }
        }
    }

    let validated = draft_pages(root)?;

    fs::create_dir_all(&templates).map_err(|e| e.to_string())?;

    let tmp = tempdir().map_err(|e| e.to_string())?;
    for (rel_path, content) in &validated {
        let dest = tmp.path().join(rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let wrapped = format!("{}\n",crate::legacy_ai::plain_markdown(content,None).trim_end());
        fs::write(&dest, wrapped).map_err(|e| e.to_string())?;
    }

    log_progress(
        root,
        &format!("検査を通過した{}ページを保存しています", validated.len()),
    );
    for (rel_path, _) in &validated {
        let src = tmp.path().join(rel_path);
        let dest = templates.join(rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(&src, &dest).map_err(|e| e.to_string())?;
    }

    // 自動で下書きサイトをビルド
    log_progress(root, "下書きサイトをビルドしています");
    let _ = build(&templates, &generated, &output, true, Some(root));

    Ok(())
}

pub(crate) fn draft_pages(root: &Path) -> Result<Vec<(String, String)>, String> {
    draft_pages_with_instruction(root, "Create a comprehensive Japanese MkDocs manual.")
}

pub(crate) fn draft_pages_with_instruction(root: &Path, instruction: &str) -> Result<Vec<(String, String)>, String> {
    let config = read_config(root);
    let brief = match super::config::read_brief(root) {
        Some(content) => content,
        None => {
            let brief_path = root.join(".munin").join("brief.md");
            if let Some(parent) = brief_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&brief_path, DEFAULT_BRIEF).map_err(|e| e.to_string())?;
            DEFAULT_BRIEF.to_string()
        }
    };

    log_progress(root, "プロジェクトの構造と画面情報を調べています");
    let app_context = super::context::build_application_context(root);

    let draft_prompt = format!("{}\n\n今回の依頼（スクリーンショットなし）:\n{instruction} Return JSON pages, with index.md required and at most eight pages. Write actual prose and Mermaid directly as ordinary Markdown. Do not use AI tags, metadata comments or screenshot tasks. Do not invent UI labels or product facts.\nInput JSON: {}",crate::rich_template::guide(),json!({"context":app_context.prompt_summary,"brief":brief}));

    let schema = json!({
        "type": "object",
        "properties": {
            "pages": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"}
                    },
                    "required": ["path", "content"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["pages"],
        "additionalProperties": false
    });

    log_progress(root, "AIに章立てと原稿案を依頼しています");
    let result = super::agent::traced_candidate(root, &draft_prompt, &schema, &config.agent, &config.model)?;
    log_progress(root, "AIの回答を検査し、原稿ファイルを準備しています");
    validate_draft_pages(&result, &config.agent)
}

pub(crate) fn validate_draft_pages(result: &Value, agent: &str) -> Result<Vec<(String,String)>,String> {
    let pages = result
        .get("pages")
        .and_then(|p| p.as_array())
        .ok_or_else(|| format!("{agent} returned an invalid page list"))?;

    if pages.is_empty() || pages.len() > 8 {
        return Err(format!("{agent} returned an invalid page list"));
    }

    let mut validated = Vec::new();
    let mut has_index = false;

    for p in pages {
        let path_str = p.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let content = p.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let rel = Path::new(path_str);
        if rel.is_absolute()
            || path_str.contains("..")
            || rel.extension().is_none_or(|ext| ext != "md")
            || path_str.is_empty()
        {
            return Err(format!("Invalid draft page path: {path_str}"));
        }
        if path_str == "index.md" {
            has_index = true;
        }
        validated.push((path_str.to_string(), content.to_string()));
    }

    if !has_index {
        return Err(format!("{agent} draft must include index.md"));
    }

    Ok(validated)
}

pub fn record_screenshot(root: &Path, task_id: &str, image: &Path) -> Result<(), String> {
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    let task = find_task(&templates, task_id)?;
    record_screenshot_task(root, &task, image)
}

pub(crate) fn record_screenshot_task(
    root: &Path,
    task: &super::task::Task,
    image: &Path,
) -> Result<(), String> {
    super::task::ensure_unlocked(task)?;
    let current = super::task::tasks_for_page(root, &task.page)?
        .into_iter()
        .find(|item| item.id == task.id)
        .ok_or("撮影タグが原稿から削除されています。")?;
    super::task::ensure_unlocked(&current)?;
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    if task.kind != "screenshot" {
        return Err(format!("Task is not a screenshot: {}", task.id));
    }

    let abs_image = if image.is_absolute() {
        image.to_path_buf()
    } else {
        root.join(image)
    };

    super::capture_validation::check_image(root, &task.id, &abs_image)?;

    let ext = abs_image
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if ext != "png" || !abs_image.is_file() {
        return Err("Screenshot must be a PNG file".to_string());
    }

    // Keep the MarkIts scene from the current generated image and paint it onto
    // the new capture. A plain recapture otherwise replaces the image and drops
    // every manually placed annotation.
    let previous_scene = match prompt_markits_scene(&task.prompt)? {
        Some(scene) => Some(scene),
        None => previous_markits_scene(root, &templates, &task)?,
    };

    let file_name = abs_image
        .file_name()
        .ok_or("Invalid image filename")?
        .to_string_lossy()
        .into_owned();

    let page_path = if templates.join(&task.page).is_file() {
        templates.join(&task.page)
    } else {
        super::editor::document_path(root, &task.page)?
    };
    let (dest_image, asset_path) = super::config::asset_destination(root, &page_path, &file_name)?;
    fs::create_dir_all(dest_image.parent().ok_or("Invalid asset destination")?)
        .map_err(|e| e.to_string())?;
    if dest_image != abs_image {
        if let Some(mut scene) = previous_scene {
            let capture = fs::read(&abs_image).map_err(|e| e.to_string())?;
            let dimensions = image::load_from_memory(&capture)
                .map_err(|e| format!("撮影画像を読み込めません: {e}"))?
                .dimensions();
            let (width, height) = dimensions;
            crate::markits_scene::scale_markits_scene(&mut scene, width, height)?;
            let scene_json = serde_json::to_string(&scene).map_err(|e| e.to_string())?;
            let mut rendered = markits::raster::render_composed_png_bytes(&scene_json, &capture)
                .map_err(|e| format!("MarkIts注釈を再適用できません: {e}"))?;
            let source_url = format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&capture)
            );
            rendered = markits::raster::embed_png_text_chunk(
                &rendered,
                "markits:annotations",
                &scene_json,
            )
            .map_err(|e| e.to_string())?;
            rendered = markits::raster::embed_png_text_chunk(
                &rendered,
                "markits:source_image",
                &source_url,
            )
            .map_err(|e| e.to_string())?;
            fs::write(&dest_image, rendered).map_err(|e| e.to_string())?;
            log_progress(
                root,
                &format!(
                    "{} の前回のMarkIts注釈を新しい撮影画像へ再適用しました",
                    task.id
                ),
            );
        } else {
            fs::copy(&abs_image, &dest_image).map_err(|e| e.to_string())?;
        }
    }

    let alt_text = &task.id;
    let body = format!("![{alt_text}]({asset_path})");

    update_task_in_docs(&templates, &task, &body, None)?;
    save_answer(&root.join("manual").join("ai"), &task, &body)?;
    Ok(())
}

fn prompt_markits_scene(prompt: &str) -> Result<Option<Value>, String> {
    let Some((_, specification)) = prompt.split_once("MarkIts アノテーション仕様:") else {
        return Ok(None);
    };
    static JSON_FENCE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)```json\s*\n(.*?)\n\s*```").unwrap());
    let json = JSON_FENCE_RE
        .captures(specification)
        .and_then(|capture| capture.get(1))
        .ok_or("AI撮影タグのMarkIts注釈仕様にJSONコードブロックがありません")?;
    let scene: Value = serde_json::from_str(json.as_str())
        .map_err(|error| format!("AI撮影タグのMarkIts注釈仕様が不正です: {error}"))?;
    if !scene.get("annotations").is_some_and(Value::is_array) {
        return Err("AI撮影タグのMarkIts注釈仕様にannotations配列がありません".into());
    }
    Ok(Some(scene))
}

fn previous_markits_scene(
    root: &Path,
    templates: &Path,
    task: &super::task::Task,
) -> Result<Option<Value>, String> {
    let page_path = if templates.join(&task.page).is_file() {
        templates.join(&task.page)
    } else {
        templates.parent().unwrap_or(templates).join(&task.page)
    };
    let Ok(content) = fs::read_to_string(&page_path) else {
        return Ok(None);
    };
    let tags = parse_page_tags(&task.page, &content, &mut Default::default())?;
    let Some(body) = tags.into_iter().find_map(|tag| match tag {
        super::task::PageTag::Generated {
            task: generated,
            body,
            ..
        } if generated.id == task.id => Some(body),
        _ => None,
    }) else {
        return Ok(None);
    };
    static IMAGE_LINK_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"!\[[^\]]*\]\((?P<path>[^)]+)\)").unwrap());
    let Some(link) = IMAGE_LINK_RE
        .captures(&body)
        .and_then(|capture| capture.name("path"))
    else {
        return Ok(None);
    };
    let linked = Path::new(link.as_str());
    if linked.is_absolute() {
        return Ok(None);
    }
    let Ok(old_image) = page_path
        .parent()
        .unwrap_or(root)
        .join(linked)
        .canonicalize()
    else {
        return Ok(None);
    };
    let canonical_root = root.canonicalize().map_err(|error| error.to_string())?;
    if !old_image.starts_with(&canonical_root) {
        return Ok(None);
    }
    let Ok(bytes) = fs::read(old_image) else {
        return Ok(None);
    };
    let Some(scene) = markits::raster::read_png_text_chunk(&bytes, "markits:annotations")
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let scene: Value = serde_json::from_str(&scene)
        .map_err(|e| format!("保存済みMarkIts注釈を読み込めません: {e}"))?;
    Ok(Some(scene))
}
