use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use pulldown_cmark::html;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use super::config::{normalize_rel_path, project_path, read_config};
use super::task::collect_target_markdown_files;

#[derive(Debug, Serialize, Deserialize)]
pub struct SavedAsset {
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct Document {
    pub page: String,
    pub content: String,
    pub revision: String,
}

fn revision(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

/// Resolve a page using the same project/docs paths used by the editor.
pub fn document_path(root: &Path, page: &str) -> Result<PathBuf, String> {
    if page.trim().is_empty()
        || Path::new(page).is_absolute()
        || !Path::new(page)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
    {
        return Err("Markdownページの相対パスを指定してください。".into());
    }
    let config = read_config(root);
    let clean_page = normalize_rel_path(page);
    let clean_docs = normalize_rel_path(&config.docs);
    let has_docs_prefix = !clean_docs.is_empty()
        && clean_docs != "."
        && (clean_page == clean_docs || clean_page.starts_with(&format!("{clean_docs}/")));

    // Try direct O(1) resolution first (checking `docs/<page>` before `<root>/<page>`
    // so `index.md` still resolves to `docs/index.md` without walking the workspace).
    let docs_page = if has_docs_prefix || clean_docs.is_empty() || clean_docs == "." {
        clean_page.clone()
    } else {
        format!("{clean_docs}/{clean_page}")
    };
    if let Ok(docs_dir) = project_path(root, &config.docs) {
        if let Ok(candidate) = project_path(root, &docs_page) {
            if candidate.starts_with(&docs_dir) && candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    let direct_path = project_path(root, &clean_page)?;
    if !has_docs_prefix {
        let abs_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        if direct_path.starts_with(&abs_root) && direct_path.is_file() {
            return Ok(direct_path);
        }
    }

    // Fallback: match known target pages when short names live inside extra target folders.
    if let Some((_, path)) = collect_target_markdown_files(root, &config)
        .into_iter()
        .find(|(name, _)| name == &clean_page)
    {
        let relative = path.strip_prefix(root).map_err(|error| error.to_string())?;
        return project_path(root, &relative.to_string_lossy());
    }
    if has_docs_prefix {
        return Ok(direct_path);
    }
    if config.targets.iter().any(|target| {
        normalize_rel_path(target) == clean_page
            && Path::new(target)
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    }) {
        return Ok(direct_path);
    }
    let docs = project_path(root, &config.docs)?;
    project_path(&docs, &clean_page)
}

pub fn create_folder(root: &Path, folder: &str) -> Result<String, String> { create_folder_at(root,folder,false) }
pub fn create_folder_at(root: &Path, folder: &str, project_relative: bool) -> Result<String, String> {
    let clean = folder.trim().replace('\\', "/");
    let clean = clean.trim_start_matches("./").to_string();
    let relative = Path::new(&clean);
    if clean.is_empty()
        || relative.is_absolute()
        || relative
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err("原稿フォルダー内の相対パスを指定してください。".into());
    }
    let config = read_config(root);
    let docs = config
        .docs
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string();
    let project_relative = if project_relative || docs.is_empty() || docs == "." { clean } else { format!("{docs}/{clean}") };
    let path = project_path(root, &project_relative)?;
    if path.exists() {
        return Err("同じ名前のファイルまたはフォルダーが既にあります。".into());
    }
    fs::create_dir_all(&path)
        .map_err(|error| format!("フォルダーを作成できませんでした: {error}"))?;
    Ok(project_relative)
}

pub fn read(root: &Path, page: &str) -> Result<Document, String> {
    let mut document=read_raw(root,page)?;
    document.content=crate::legacy_ai::plain_markdown(&document.content,Some(&root.join("manual/ai")));
    Ok(document)
}

pub(crate) fn read_if_changed(root: &Path, page: &str, expected: &str) -> Result<Option<Document>, String> {
    let mut document = read_raw(root, page)?;
    if document.revision == expected {
        return Ok(None);
    }
    document.content = crate::legacy_ai::plain_markdown(&document.content, Some(&root.join("manual/ai")));
    Ok(Some(document))
}

/// Original markup is needed only by explicit legacy migration and history readers.
pub(crate) fn read_for_ai(root:&Path,page:&str,options:&serde_json::Value)->Result<Document,String>{
    let mut document=read(root,page)?;
    if let Some(body)=options.get("body"){
        if options["revision"].as_str()!=Some(document.revision.as_str()){return Err("原稿が外部で更新されました。編集内容を確認してください。".into());}
        document.content=body.as_str().filter(|text|text.len()<=300_000).ok_or("AIへ渡す原稿が長すぎるか、不正です。")?.to_string();
    }
    Ok(document)
}

pub(crate) fn read_raw(root: &Path, page: &str) -> Result<Document, String> {
    let path = document_path(root, page)?;
    let bytes = fs::read(&path).map_err(|error| format!("原稿を開けません: {error}"))?;
    let revision = revision(&bytes);
    let content = String::from_utf8(bytes).map_err(|error| error.to_string())?;
    Ok(Document {
        page: page.to_string(),
        content,
        revision,
    })
}

pub fn save(
    root: &Path,
    page: &str,
    content: &str,
    expected_revision: Option<&str>,
) -> Result<Document, String> {
    let content = crate::legacy_ai::plain_markdown(content, None);
    save_exact(root, page, &content, expected_revision)
}

pub(crate) fn save_exact(
    root: &Path,
    page: &str,
    content: &str,
    expected_revision: Option<&str>,
) -> Result<Document, String> {
    let path = document_path(root, page)?;
    let existing = match fs::read(&path) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if existing.as_deref().map(revision).as_deref() != expected_revision {
        return Err("別の画面やツールで原稿が更新されています。外部変更と編集中の内容を確認してください。".into());
    }
    let parent = path.parent().ok_or("Invalid Markdown path")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut temporary = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    if let Ok(metadata) = fs::metadata(&path) {
        temporary
            .as_file()
            .set_permissions(metadata.permissions())
            .map_err(|error| error.to_string())?;
    }
    temporary
        .write_all(content.as_bytes())
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    if let Some(bytes) = existing {
        if fs::read(&path).map_err(|error| error.to_string())? != bytes {
            return Err("保存中に原稿が更新されました。最新の外部変更を確認してください。".into());
        }
        temporary
            .persist(&path)
            .map_err(|error| error.to_string())?;
    } else {
        temporary
            .persist_noclobber(&path)
            .map_err(|error| error.to_string())?;
    }
    Ok(Document {
        page: page.to_string(),
        content: content.to_string(),
        revision: revision(content.as_bytes()),
    })
}

pub fn save_asset(root: &Path, target_path: &str, data: &str) -> Result<SavedAsset, String> {
    let clean_path = target_path.trim().replace('\\', "/");
    if clean_path.is_empty() {
        return Err("保存先パスを指定してください。".into());
    }
    let ext = Path::new(&clean_path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    if !["png", "jpg", "jpeg", "gif", "svg", "webp"].contains(&ext.as_str()) {
        return Err(format!("対応していない画像形式です: {ext}"));
    }
    let abs_path = project_path(root, &clean_path)?;
    let parent = abs_path.parent().ok_or("Invalid asset directory")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("ディレクトリを作成できませんでした: {error}"))?;

    let base64_str = if let Some(idx) = data.find(',') {
        &data[idx + 1..]
    } else {
        data
    };
    let bytes = BASE64
        .decode(base64_str.trim().as_bytes())
        .map_err(|error| format!("画像データのデコードに失敗しました: {error}"))?;

    if crate::capture_resources::has_private_metadata(&bytes) {
        crate::capture_resources::store_upload(root,&clean_path,&bytes)?;
        return Ok(SavedAsset{path:clean_path});
    }

    if abs_path.exists() {
        if let Ok(existing_bytes) = fs::read(&abs_path) {
            if existing_bytes != bytes {
                if let Ok(backup_dir) = project_path(
                    root,
                    &format!(".munin/asset-backups/{}", crate::screenshots::new_id("asset")),
                ) {
                    let _ = fs::create_dir_all(&backup_dir);
                    if let Some(name) = abs_path.file_name() {
                        let _ = fs::write(backup_dir.join(name), &existing_bytes);
                    }
                }
            }
        }
    }

    let mut temporary = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    temporary
        .write_all(&bytes)
        .map_err(|error| error.to_string())?;
    temporary
        .persist(&abs_path)
        .map_err(|error| error.to_string())?;

    Ok(SavedAsset { path: clean_path })
}

pub fn render_html(root: &Path, page: &str, content: &str) -> Result<String, String> {
    document_path(root, page)?;
    let expanded = crate::snippets::expand_markdown(root, content).content;
    let mut body = String::new();
    html::push_html(&mut body, crate::gfm::events(&expanded).into_iter());
    // srcdoc resolves ordinary hrefs against the app URL. Keep links inert until
    // the parent installs its navigation handler (iframe load can be delayed).
    static ANCHOR_TAGS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?i)<a\b[^>]*>"#).unwrap());
    let anchor_tags = &*ANCHOR_TAGS;
    static HREF_ATTR: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?i)\s+href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).unwrap());
    let href_attr = &*HREF_ATTR;
    body = anchor_tags
        .replace_all(&body, |anchor: &regex::Captures| {
            href_attr
                .replace_all(&anchor[0], |href: &regex::Captures| {
                    let value = href[0].split_once('=').unwrap().1.trim();
                    format!(" data-preview-href={value} role=\"link\" tabindex=\"0\"")
                })
                .into_owned()
        })
        .into_owned();
    // Markdown images and literal HTML <img> tags both reach this HTML output.
    // Embed local project images because the iframe intentionally permits data: images only.
    static IMAGE_TAGS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?i)<img\b[^>]*\bsrc=["'](?P<src>[^"']+)["'][^>]*>"#).unwrap());
    let image_tags = &*IMAGE_TAGS;
    let mut inlined_body = String::with_capacity(body.len());
    let mut last_end = 0;
    for captures in image_tags.captures_iter(&body) {
        let source = captures.name("src").unwrap();
        inlined_body.push_str(&body[last_end..source.start()]);
        let replacement = if !source.as_str().contains("://")
            && !source.as_str().starts_with('/')
            && !source.as_str().starts_with("data:")
        {
            super::preview::preview_asset(root, page, source.as_str()).ok()
        } else {
            None
        };
        inlined_body.push_str(replacement.as_deref().unwrap_or(source.as_str()));
        last_end = source.end();
    }
    inlined_body.push_str(&body[last_end..]);
    Ok(format!(
        r#"<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>body{{font:16px/1.8 system-ui,sans-serif;color:#26342f;background:#fff;box-sizing:border-box;width:100%;max-width:906px;margin:32px auto;padding:0 28px}}h1,h2,h3{{line-height:1.4}}h1{{font-size:30px}}h2{{border-bottom:1px solid #dbe4df;padding-bottom:8px}}a{{color:#246b54;cursor:pointer;text-decoration:underline}}pre,code{{font-family:ui-monospace,monospace;background:#f2f5f3}}code{{padding:2px 4px}}pre{{padding:16px;overflow:auto}}img{{max-width:100%;height:auto}}table{{border-collapse:collapse;width:100%}}td,th{{border:1px solid #dbe4df;padding:8px;text-align:left}}blockquote{{border-left:3px solid #74a58a;margin-left:0;padding-left:18px;color:#52665a}}.markdown-alert-note{{border-color:#0969da}}.markdown-alert-tip{{border-color:#1a7f37}}.markdown-alert-important{{border-color:#8250df}}.markdown-alert-warning{{border-color:#9a6700}}.markdown-alert-caution{{border-color:#cf222e}}blockquote[class^="markdown-alert-"]{{padding:10px 18px;background:#f6f8fa}}blockquote[class^="markdown-alert-"]::before{{display:block;font-weight:650;}}blockquote.markdown-alert-note::before{{content:"メモ"}}blockquote.markdown-alert-tip::before{{content:"ヒント"}}blockquote.markdown-alert-important::before{{content:"重要"}}blockquote.markdown-alert-warning::before{{content:"警告"}}blockquote.markdown-alert-caution::before{{content:"注意"}}</style></head><body>{inlined_body}</body></html>"#
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn ai_reads_unsaved_snapshot_without_writing_and_rejects_external_changes(){
        let root=tempfile::tempdir().unwrap();std::fs::create_dir(root.path().join("docs")).unwrap();std::fs::write(root.path().join("docs/index.md"),"Saved").unwrap();
        let original=super::read(root.path(),"index.md").unwrap();let options=serde_json::json!({"body":"Unsaved 😀\nNew paragraph","revision":original.revision});
        let snapshot=super::read_for_ai(root.path(),"index.md",&options).unwrap();assert_eq!(snapshot.content,"Unsaved 😀\nNew paragraph");assert_eq!(std::fs::read_to_string(root.path().join("docs/index.md")).unwrap(),"Saved");
        std::fs::write(root.path().join("docs/index.md"),"External edit").unwrap();assert!(super::read_for_ai(root.path(),"index.md",&options).is_err());
    }
    use super::*;

    #[test]
    fn create_folder_supports_project_root_and_context_paths() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("README.md"), "# Project").unwrap();
        assert_eq!(create_folder(root.path(), "通常作成").unwrap(), "通常作成");
        assert_eq!(create_folder_at(root.path(), "./右クリック/子", true).unwrap(), "右クリック/子");
        assert!(root.path().join("通常作成").is_dir());
        assert!(root.path().join("右クリック/子").is_dir());
        assert!(create_folder_at(root.path(), "./右クリック/子", true).is_err());
        for path in [".", "./", "../outside", "./../outside", "/absolute"] {
            assert!(create_folder_at(root.path(), path, true).is_err(), "{path}");
        }

        let legacy = tempfile::tempdir().unwrap();
        fs::create_dir(legacy.path().join("docs")).unwrap();
        assert_eq!(create_folder(legacy.path(), "guide/advanced").unwrap(), "docs/guide/advanced");
        assert!(legacy.path().join("docs/guide/advanced").is_dir());
    }

    #[test]
    fn editing_removes_legacy_tags_and_detects_external_changes() {
        let root = tempfile::tempdir().unwrap();
        let original = "# Guide\n<!-- ai:task id=shot kind=screenshot\nCapture\n-->\n";
        let created = save(root.path(), "guide.md", original, None).unwrap();
        assert_eq!(read(root.path(), "guide.md").unwrap().content, crate::legacy_ai::plain_markdown(original,None));
        let updated = save(
            root.path(),
            "guide.md",
            &(original.to_string() + "Updated\n"),
            Some(&created.revision),
        )
        .unwrap();
        assert!(!updated.content.contains("ai:task"));
        assert!(updated.content.contains("Updated"));
        fs::write(root.path().join("guide.md"), "External edit").unwrap();
        assert!(save(
            root.path(),
            "guide.md",
            "Overwrite",
            Some(&updated.revision)
        )
        .is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("guide.md")).unwrap(),
            "External edit"
        );
        assert!(save(root.path(), "guide.md", "Overwrite", None).is_err());
        assert!(save(root.path(), "../outside.md", "Escape", None).is_err());
        assert!(save(root.path(), "image.png", "Not Markdown", None).is_err());
    }

    #[test]
    fn preview_supports_markdown_and_blocks_script_execution() {
        let root = tempfile::tempdir().unwrap();
        let html = render_html(
            root.path(),
            "new.md",
            "# Hello\n\n**Bold**\n\n| A | B |\n|---|---|\n| 1 | 2 |\n",
        )
        .unwrap();
        assert!(html.contains("<strong>Bold</strong>"));
        assert!(html.contains("<table>"));
        assert!(html.contains("default-src 'none'"));
    }

    #[test]
    fn preview_links_cannot_navigate_before_interception() {
        let root = tempfile::tempdir().unwrap();
        let rendered = render_html(
            root.path(),
            "index.md",
            "[Heading](#heading)\n\n[Other](other.md)\n\n<a href='index.md#raw'>Raw</a>",
        )
        .unwrap();
        assert!(rendered.contains("data-preview-href=\"#heading\""));
        assert!(rendered.contains("data-preview-href=\"other.md\""));
        assert!(rendered.contains("data-preview-href='index.md#raw'"));
        assert!(!rendered.contains(" href="));
        assert!(rendered.contains("role=\"link\" tabindex=\"0\""));
    }

    #[test]
    fn preview_embeds_images_from_external_readme_and_nested_docs() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/images")).unwrap();
        fs::write(root.path().join("README.md"), "# Images").unwrap();
        let image = BASE64.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==").unwrap();
        fs::write(root.path().join("markits.png"), &image).unwrap();
        fs::write(root.path().join("docs/images/example.png"), &image).unwrap();

        let html = render_html(
            root.path(),
            "README.md",
            "<img src=\"markits.png\" alt=\"logo\">\n\n![Example](docs/images/example.png)",
        )
        .unwrap();
        assert_eq!(html.matches("src=\"data:image/png;base64,").count(), 2);
        assert!(!html.contains("src=\"markits.png\""));
        assert!(!html.contains("src=\"docs/images/example.png\""));
    }

    #[test]
    fn save_asset_persists_image_and_validates_path_and_extension() {
        let root = tempfile::tempdir().unwrap();
        let tiny_png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let data_uri = format!("data:image/png;base64,{tiny_png}");

        let saved = save_asset(root.path(), "docs/assets/test.png", &data_uri).unwrap();
        assert_eq!(saved.path, "docs/assets/test.png");
        assert!(root.path().join("docs/assets/test.png").is_file());

        // Without data URI prefix
        let saved_raw = save_asset(root.path(), "docs/assets/raw.png", tiny_png).unwrap();
        assert_eq!(saved_raw.path, "docs/assets/raw.png");
        assert!(root.path().join("docs/assets/raw.png").is_file());

        // Reject invalid extensions
        assert!(save_asset(root.path(), "docs/assets/script.sh", tiny_png).is_err());
        assert!(save_asset(root.path(), "docs/assets/page.md", tiny_png).is_err());

        // Reject escaping paths
        assert!(save_asset(root.path(), "../escape.png", tiny_png).is_err());
    }

    #[test]
    fn document_path_resolves_docs_root_and_normalized_paths() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/sub")).unwrap();
        fs::write(root.path().join("index.md"), "# Root").unwrap();
        fs::write(root.path().join("README.md"), "# Readme").unwrap();
        fs::write(root.path().join("docs/index.md"), "# Docs").unwrap();
        fs::write(root.path().join("docs/sub/page.md"), "# Sub").unwrap();

        assert_eq!(
            document_path(root.path(), "index.md").unwrap(),
            project_path(root.path(), "docs/index.md").unwrap()
        );
        assert_eq!(
            document_path(root.path(), "README.md").unwrap(),
            project_path(root.path(), "README.md").unwrap()
        );
        assert_eq!(
            document_path(root.path(), "./docs\\sub\\page.md").unwrap(),
            project_path(root.path(), "docs/sub/page.md").unwrap()
        );
    }
}
