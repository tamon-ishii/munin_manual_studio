use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use regex::Regex;
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use super::agent::get_agents;
use super::builder::build;
use super::config::{has_config, project_path, read_config, DEFAULT_BRIEF};
use super::task::{
    collect_target_markdown_files, parse_page_tags, utc_now,
    PageTag,
};

pub fn render_page_markdown(
    templates: &Path,
    generated: &Path,
    page_rel: &Path,
    _draft: bool,
) -> Result<String, String> {
    let page_path = if templates.join(page_rel).is_file() {
        templates.join(page_rel)
    } else if let Some(parent) = templates.parent() {
        if parent.join(page_rel).is_file() {
            parent.join(page_rel)
        } else {
            templates.join(page_rel)
        }
    } else {
        templates.join(page_rel)
    };
    if !page_path.is_file() {
        return Err(format!("Preview page is missing: {}", page_rel.display()));
    }
    let content = fs::read_to_string(&page_path).map_err(|e| e.to_string())?;
    Ok(crate::legacy_ai::plain_markdown(&content, Some(generated))
        .replace("{{BUILD_TIMESTAMP}}", &utc_now()))
}

fn inline_asset_path(output: &Path, reference: &str) -> PathBuf {
    let clean = reference.split(['?', '#']).next().unwrap_or(reference);
    let direct = output.join(clean.trim_start_matches(|c| c == '.' || c == '/'));
    if direct.is_file() { return direct; }
    if let Some(name) = Path::new(clean).file_name() {
        for entry in WalkDir::new(output).into_iter().filter_map(|entry| entry.ok()) {
            if entry.file_type().is_file() && entry.file_name() == name { return entry.path().to_path_buf(); }
        }
    }
    direct
}

fn built_page_path(output: &Path, page: &Path) -> PathBuf {
    let direct = output.join(page);
    if !direct.is_file() {
        if let Some(parent) = page.parent() {
            let nested = output.join(parent).join(page.file_stem().unwrap_or_default()).join("index.html");
            if nested.is_file() { return nested; }
        }
    }
    direct
}

pub fn inline_html_assets(output: &Path, html_text: &str) -> String {
    let css_pattern = Regex::new(
        r#"(?i)<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["'](?P<href>[^"']+)["'][^>]*>"#,
    )
    .unwrap();

    let mut step1 = String::new();
    let mut last_idx = 0;
    for cap in css_pattern.captures_iter(html_text) {
        let m = cap.get(0).unwrap();
        step1.push_str(&html_text[last_idx..m.start()]);
        let href = cap.name("href").unwrap().as_str();
        let css_path = inline_asset_path(output, href);

        if css_path.is_file() {
            if let Ok(css_content) = fs::read_to_string(&css_path) {
                step1.push_str(&format!(
                    "<style>/* inlined {href} */\n{css_content}\n</style>"
                ));
                last_idx = m.end();
                continue;
            }
        }
        step1.push_str(m.as_str());
        last_idx = m.end();
    }
    step1.push_str(&html_text[last_idx..]);

    let img_pattern = Regex::new(r#"(?i)<img\s+[^>]*src=["'](?P<src>[^"']+)["'][^>]*>"#).unwrap();

    let mut step2 = String::new();
    last_idx = 0;
    for cap in img_pattern.captures_iter(&step1) {
        let m = cap.get(0).unwrap();
        step2.push_str(&step1[last_idx..m.start()]);
        let src = cap.name("src").unwrap().as_str();
        let img_path = inline_asset_path(output, src);

        if img_path.is_file() {
            let ext = img_path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            let mime = match ext.as_str() {
                "png" => Some("image/png"),
                "jpg" | "jpeg" => Some("image/jpeg"),
                "gif" => Some("image/gif"),
                "webp" => Some("image/webp"),
                "svg" => Some("image/svg+xml"),
                _ => None,
            };
            if let Some(mime_type) = mime {
                if let Ok(metadata) = fs::metadata(&img_path) {
                    if metadata.len() < 10_000_000 {
                        if let Ok(bytes) = fs::read(&img_path) {
                            let b64 = BASE64.encode(bytes);
                            let data_uri = format!("data:{mime_type};base64,{b64}");
                            let src_match = cap.name("src").unwrap();
                            let rel_start = src_match.start() - m.start();
                            let rel_end = src_match.end() - m.start();
                            let mut tag = String::with_capacity(m.as_str().len() + data_uri.len());
                            tag.push_str(&m.as_str()[..rel_start]);
                            tag.push_str(&data_uri);
                            tag.push_str(&m.as_str()[rel_end..]);
                            step2.push_str(&tag);
                            last_idx = m.end();
                            continue;
                        }
                    }
                }
            }
        }
        step2.push_str(m.as_str());
        last_idx = m.end();
    }
    step2.push_str(&step1[last_idx..]);

    let nav_script = "<script>\n\
document.addEventListener('click', function(e) {\n\
  var a = e.target.closest('a');\n\
  if (!a) return;\n\
  var href = a.getAttribute('href');\n\
  if (!href) return;\n\
  if (href.startsWith('#')) return;\n\
  e.preventDefault();\n\
  if (/^(https?:)?\\/\\//i.test(href) || href.startsWith('mailto:')) {\n\
    window.open(a.href, '_blank');\n\
  } else {\n\
    window.parent.postMessage({ type: 'moduleloom_manual_navigate', href: href }, '*');\n\
  }\n\
});\n\
</script>\n";

    if step2.contains("</body>") {
        step2.replace("</body>", &format!("{nav_script}</body>"))
    } else {
        format!("{step2}{nav_script}")
    }
}

pub fn preview_page(root: &Path, page: &str) -> Result<String, String> {
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    let generated = root.join("manual").join("ai");
    let target = if let Ok(tp) = project_path(&templates, page) {
        if tp.is_file() {
            tp
        } else {
            project_path(root, page)?
        }
    } else {
        project_path(root, page)?
    };
    if target.extension().map_or(true, |ext| ext != "md") || !target.is_file() {
        return Err(format!("Preview page is missing: {page}"));
    }
    render_page_markdown(&templates, &generated, Path::new(page), true)
}

pub fn preview_html(root: &Path, page: &str) -> Result<String, String> {
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    let generated = root.join("manual").join("ai");
    let output = project_path(root, &config.output)?;

    let mut page_rel = PathBuf::from(page);
    if page_rel.extension().map_or(false, |ext| ext == "md") {
        page_rel.set_extension("html");
    }

    let mut target = built_page_path(&output, &page_rel);

    if !target.is_file() {
        let _ = build(&templates, &generated, &output, true, Some(root));
        target = built_page_path(&output, &page_rel);
    }

    if !target.is_file() {
        if let Ok(md_content) = preview_page(root, page) {
            let escaped = md_content
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let html_body = format!(
                "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>{}</title><style>body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 860px; margin: 30px auto; padding: 0 20px; line-height: 1.6; color: #24292f; }} pre {{ background: #f6f8fa; padding: 16px; border-radius: 6px; overflow: auto; font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace; }}</style></head><body><h2>{}</h2><pre style=\"white-space: pre-wrap;\">{}</pre></body></html>",
                page, page, escaped
            );
            return Ok(html_body);
        }
        return Err(format!(
            "HTML page is missing: {page}. Please build the manual first."
        ));
    }

    let content = fs::read_to_string(&target).map_err(|e| e.to_string())?;
    Ok(inline_html_assets(&output, &content))
}

pub fn resolve_asset_path(root: &Path, page: &str, asset: &str) -> Result<PathBuf, String> {
    let config = read_config(root);
    let templates = project_path(root, &config.docs)?;
    let configured_assets = project_path(root, &config.assets).ok();
    let generated = root.join("manual").join("ai");
    let page_path = super::editor::document_path(root, page)?;

    let unescaped = crate::quality::decode_html_attr(
        asset.trim_start_matches('<').trim_end_matches('>').trim(),
    );
    let without_suffix = unescaped.split(['?', '#']).next().unwrap_or(&unescaped);
    let decoded = percent_encoding::percent_decode_str(without_suffix)
        .decode_utf8_lossy()
        .into_owned();
    let clean_asset = decoded.trim();
    let asset_path = Path::new(clean_asset);
    if asset_path.is_absolute() {
        return Err("Preview image must be project-relative".to_string());
    }
    let asset_name = asset_path.file_name().unwrap_or_default();

    let mut candidate_paths = vec![
        page_path
            .parent()
            .map(|p| p.join(clean_asset))
            .unwrap_or_default(),
        root.join(clean_asset),
        templates.join("assets").join(asset_name),
        templates.join(clean_asset),
        templates.join("assets").join(clean_asset),
        generated.join("assets").join(asset_name),
    ];
    if let Some(assets_dir) = configured_assets {
        candidate_paths.push(assets_dir.join(clean_asset));
        candidate_paths.push(assets_dir.join(asset_name));
    }

    let canonical_root = root.canonicalize().map_err(|e| e.to_string())?;
    for cand in &candidate_paths {
        let Ok(canonical) = cand.canonicalize() else {
            continue;
        };
        if canonical.starts_with(&canonical_root) && canonical.is_file() {
            return Ok(canonical);
        }
    }

    Err(format!("Preview image is missing: {asset}"))
}

#[derive(PartialEq)]
struct AssetRevision {
    len: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}

fn asset_revision(meta: &fs::Metadata) -> Option<AssetRevision> {
    Some(AssetRevision {
        len: meta.len(),
        modified: meta.modified().ok()?,
        #[cfg(unix)]
        changed: {
            use std::os::unix::fs::MetadataExt;
            (meta.ctime(), meta.ctime_nsec())
        },
    })
}

struct CachedAsset {
    path: PathBuf,
    revision: AssetRevision,
    data: String,
}

// Bound retained encoded images across workspaces. Never hold this lock during I/O.
static ASSET_CACHE: std::sync::Mutex<Vec<CachedAsset>> = std::sync::Mutex::new(Vec::new());
const ASSET_CACHE_BYTES: usize = 32 * 1024 * 1024;

pub fn preview_asset(root: &Path, page: &str, asset: &str) -> Result<String, String> {
    let img = resolve_asset_path(root, page, asset)?;
    let ext = img
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
    .ok_or_else(|| "Unsupported preview image".to_string())?;

    let meta = fs::metadata(&img).map_err(|e| e.to_string())?;
    if meta.len() > 10_000_000 {
        return Err("Unsupported preview image".to_string());
    }

    let revision = asset_revision(&meta);
    if let (Some(revision), Ok(cache)) = (&revision, ASSET_CACHE.lock()) {
        if let Some(entry) = cache.iter().find(|entry| entry.path == img && &entry.revision == revision) {
            return Ok(entry.data.clone());
        }
    }
    let bytes = fs::read(&img).map_err(|e| e.to_string())?;
    let b64 = BASE64.encode(bytes);
    let data = format!("data:{mime};base64,{b64}");
    // Do not cache a read that overlapped an external image update.
    if let Some(revision) = revision {
        if fs::metadata(&img).ok().and_then(|meta| asset_revision(&meta)).as_ref() == Some(&revision) {
            if let Ok(mut cache) = ASSET_CACHE.lock() {
                cache.retain(|entry| entry.path != img);
                let mut retained: usize = cache.iter().map(|entry| entry.data.len()).sum();
                while retained + data.len() > ASSET_CACHE_BYTES && !cache.is_empty() {
                    retained -= cache.remove(0).data.len();
                }
                cache.push(CachedAsset { path: img, revision, data: data.clone() });
            }
        }
    }
    Ok(data)
}

pub fn get_state(root: &Path) -> Result<serde_json::Value, String> {
    workspace_state(root, true)
}

pub(crate) fn get_editor_state(root: &Path) -> Result<serde_json::Value, String> {
    workspace_state(root, false)
}

fn collect_workspace_tree(root: &Path, config: &crate::config::ManualConfig) -> (Vec<String>, Vec<serde_json::Value>) {
    let target_files = collect_target_markdown_files(root, config);
    let mut pages: Vec<String> = target_files.into_iter().map(|(rel, _)| rel).collect();
    pages.sort();
    let output_rel = crate::config::skippable_output_rel(config);
    let project_entries: Vec<serde_json::Value> = WalkDir::new(root)
        .follow_links(false)
        .max_depth(8)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            crate::config::should_keep_walk_entry(root, entry, output_rel.as_deref())
        })
        .filter_map(Result::ok)
        .filter(|entry| entry.depth() > 0)
        .take(5000)
        .filter_map(|entry| {
            entry.path().strip_prefix(root).ok().map(|path| {
                json!({
                    "path": path.to_string_lossy().replace('\\', "/"),
                    "directory": entry.file_type().is_dir(),
                })
            })
        })
        .collect();
    (pages, project_entries)
}

pub(crate) fn workspace_tree(root: &Path) -> Result<serde_json::Value, String> {
    let config = read_config(root);
    project_path(root, &config.docs)?;
    let (pages, project_entries) = collect_workspace_tree(root, &config);
    Ok(json!({"pages": pages, "project_entries": project_entries}))
}

fn workspace_state(root: &Path, legacy_previews: bool) -> Result<serde_json::Value, String> {
    let config = read_config(root);
    project_path(root, &config.docs)?;
    let output = project_path(root, &config.output)?;
    let (pages, project_entries) = collect_workspace_tree(root, &config);
    let first_page = if pages.contains(&"index.md".to_string()) {
        "index.md"
    } else {
        pages.first().map(|s| s.as_str()).unwrap_or("")
    };
    let preview = if legacy_previews && !first_page.is_empty() {
        preview_page(root, first_page).unwrap_or_default()
    } else {
        String::new()
    };

    let index_html = output.join("index.html");
    // Reading workspace state must not build or alter publication output.

    let preview_html_content = if legacy_previews && index_html.is_file() {
        fs::read_to_string(&index_html)
            .map(|c| inline_html_assets(&output, &c))
            .unwrap_or_default()
    } else {
        String::new()
    };

    let brief = crate::config::read_brief(root).unwrap_or_else(|| DEFAULT_BRIEF.to_string());

    let has_cfg = has_config(root);

    static IMAGE_LINK: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"!\[[^\]]*\]\((?P<path>[^)]+)\)").unwrap());
    let mut image_assets = HashMap::new();
    for (page, path) in if legacy_previews { collect_target_markdown_files(root, &config) } else { Vec::new() } {
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(tags) = parse_page_tags(&page, &content, &mut Default::default()) else {
            continue;
        };
        for tag in tags {
            if let PageTag::Generated { task, body, .. } = tag {
                if task.kind == "screenshot" {
                    if let Some(asset) = IMAGE_LINK
                        .captures(&body)
                        .and_then(|found| found.name("path"))
                    {
                        image_assets.insert(task.id, asset.as_str().to_string());
                    }
                }
            }
        }
    }
    let has_html = if legacy_previews {
        !preview_html_content.is_empty()
    } else {
        crate::builder::published_entry(root, &config.output).is_ok()
    };

    Ok(json!({
        "has_config": has_cfg,
        "alert_icons": crate::gfm::alert_icons_enabled(root),
        "config": config,
        "agents": get_agents(),
        "brief": brief,



        "image_assets": image_assets,
        "capture_sources": if legacy_previews { serde_json::to_value(super::capture_source::read(root)?).map_err(|e|e.to_string())? } else { json!({}) },
        "pages": pages,
        "project_entries": project_entries,
        "preview": preview,
        "preview_html": preview_html_content,
        "has_html": has_html,
    }))
}


#[cfg(test)]
mod state_read_tests {
    use super::*;

    #[test]
    fn inlined_assets_keep_query_fallback_and_missing_reference_behavior() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(root.join("nested/site.css"), "body{color:red}").unwrap();
        fs::write(root.join("nested/image.png"), b"image bytes").unwrap();
        let html = r#"<link rel="stylesheet" href="site.css?v=1#theme"><img src="nested/image.png#preview"><img src="missing.png">"#;
        let result = inline_html_assets(root, html);
        assert!(result.contains("body{color:red}"));
        assert!(result.contains(&format!("data:image/png;base64,{}", BASE64.encode(b"image bytes"))));
        assert!(result.contains(r#"<img src="missing.png">"#));
    }

    #[test]
    fn publication_preview_prefers_direct_html_then_directory_index() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join("published/guide")).unwrap();
        fs::write(root.join("manual_setting.json"), r#"{"docs":"docs","output":"published"}"#).unwrap();
        fs::write(root.join("published/guide/index.html"), "nested page").unwrap();
        assert!(preview_html(root, "guide.md").unwrap().starts_with("nested page"));
        fs::write(root.join("published/guide.html"), "direct page").unwrap();
        assert!(preview_html(root, "guide.md").unwrap().starts_with("direct page"));
    }

    #[test]
    fn cached_images_refresh_after_replacement_and_reject_deleted_files() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/index.md"), "# Images").unwrap();
        let image = root.join("docs/image.svg");
        fs::write(&image, "<svg>A</svg>").unwrap();
        let first = preview_asset(root, "index.md", "image.svg").unwrap();
        assert_eq!(preview_asset(root, "index.md", "image.svg").unwrap(), first);
        // Restoring mtime must not hide a changed file length.
        let modified = fs::metadata(&image).unwrap().modified().unwrap();
        fs::write(&image, "<svg>Replacement</svg>").unwrap();
        fs::File::options().write(true).open(&image).unwrap().set_modified(modified).unwrap();
        let updated = preview_asset(root, "index.md", "image.svg").unwrap();
        assert_ne!(updated, first);
        assert_eq!(updated, format!("data:image/svg+xml;base64,{}", BASE64.encode("<svg>Replacement</svg>")));
        fs::remove_file(&image).unwrap();
        assert!(preview_asset(root, "index.md", "image.svg").is_err());
    }


    #[test]
    fn editor_state_keeps_workspace_metadata_without_generating_previews() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join("published")).unwrap();
        fs::write(root.join("docs/index.md"),"# Workspace\n").unwrap();
        fs::write(root.join("manual_setting.json"),r#"{"docs":"docs","output":"published","targets":["docs"]}"#).unwrap();
        fs::write(root.join("published/index.html"),"<h1>Publication</h1>").unwrap();
        let full=get_state(root).unwrap();
        let editor=get_editor_state(root).unwrap();
        for key in ["config","brief","pages","project_entries","capture_sources","agents","has_config","has_html"] {
            assert_eq!(editor[key],full[key],"{key}");
        }
        assert_eq!(editor["preview"],"");
        assert_eq!(editor["preview_html"],"");
        assert!(full["preview_html"].as_str().unwrap().contains("Publication"));
        assert_eq!(fs::read_to_string(root.join("docs/index.md")).unwrap(),"# Workspace\n");
    }
    #[test]
    fn editor_ignores_retired_capture_settings() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        fs::create_dir_all(root.join("manual")).unwrap();
        fs::create_dir_all(root.join(".munin")).unwrap();
        fs::write(root.join("manual/capture_sources.json"),"invalid legacy settings").unwrap();
        fs::write(root.join(".munin/capture-settings.json"),"invalid legacy settings").unwrap();
        fs::write(root.join(".munin/launch_commands.json"),"invalid legacy settings").unwrap();
        assert_eq!(get_editor_state(root).unwrap()["capture_sources"],json!({}));
        assert!(crate::run(root,"state", &[("--json",r#"{"editor":true}"#)]).is_ok());
        assert_eq!(fs::read_to_string(root.join("manual/capture_sources.json")).unwrap(),"invalid legacy settings");
    }
    #[test]
    fn state_reads_do_not_create_publication_output() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/index.md"), "# Read-only workspace\n").unwrap();
        fs::write(root.join("manual_setting.json"), r#"{"docs":"docs","output":"published","targets":["docs"]}"#).unwrap();
        let state = get_state(root).unwrap();
        assert_eq!(state["has_html"], false);
        assert!(!root.join("published").exists());
        assert!(!root.join("mkdocs.yml").exists());
        assert_eq!(fs::read_to_string(root.join("docs/index.md")).unwrap(), "# Read-only workspace\n");
        fs::create_dir_all(root.join("published")).unwrap();
        fs::write(root.join("published/index.html"), "<h1>Previously published</h1>").unwrap();
        assert_eq!(get_state(root).unwrap()["has_html"], true);
        assert_eq!(fs::read_to_string(root.join("published/index.html")).unwrap(), "<h1>Previously published</h1>");
    }

    #[test]
    fn workspace_tree_excludes_output_hidden_and_vendor_dirs_and_reads_munin_brief() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/index.md"), "# Index\n").unwrap();
        fs::write(
            root.join("manual_setting.json"),
            r#"{"docs":"docs","output":"published_out","targets":["docs"]}"#,
        )
        .unwrap();
        for dir in [".git", ".munin", ".venv", ".github", "venv", "node_modules", "target", "__pycache__", "published_out"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("ignored.md"), "# Ignored\n").unwrap();
        }
        fs::write(root.join("published_out/brief.md"), "Wiped output brief").unwrap();
        fs::write(root.join(".munin/brief.md"), "Persistent internal brief").unwrap();

        let state = get_editor_state(root).unwrap();
        assert_eq!(state["brief"], "Persistent internal brief");
        let entries: Vec<&str> = state["project_entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["path"].as_str())
            .collect();
        for hidden in [".git", ".munin", ".venv", ".github", "venv", "node_modules", "target", "__pycache__", "published_out"] {
            assert!(!entries.iter().any(|p| *p == hidden || p.starts_with(&format!("{hidden}/"))), "{hidden}: {entries:?}");
        }
        assert!(entries.contains(&"docs/index.md"));
    }
}
