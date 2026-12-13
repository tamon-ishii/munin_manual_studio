//! Project-wide hierarchical outline editor storage, AI outline suggestion, and manuscript generation.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tempfile::NamedTempFile;

use crate::config::{normalize_rel_path, project_path, read_config, NavEntry};
use crate::task::{collect_target_markdown_files, get_code_block_ranges, is_inside_ranges, utc_now};

const OUTLINE_REL_PATH: &str = ".munin/outline.json";
const MAX_GENERATED_PAGES: usize = 12;

fn default_version() -> u32 {
    1
}

fn default_node_kind() -> String {
    "heading".to_string()
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct OutlineNodeStyle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
}

impl OutlineNodeStyle {
    fn is_empty(&self) -> bool {
        self.border_color.is_none()
            && self.bg_color.is_none()
            && self.text_color.is_none()
            && self.font_size.is_none()
            && self.card_size.is_none()
            && self.x.is_none()
            && self.y.is_none()
    }
}

const HEX_COLOR_SHORT_LEN: usize = 3;
const HEX_COLOR_LONG_LEN: usize = 6;
const FREE_COORD_MIN: i32 = -20_000;
const FREE_COORD_MAX: i32 = 20_000;
const MAX_TAG_LENGTH: usize = 32;

fn sanitize_hex_color_opt(raw: Option<String>) -> Option<String> {
    let value = raw?.trim().to_string();
    let hex = value.strip_prefix('#')?;
    if (hex.len() == HEX_COLOR_SHORT_LEN || hex.len() == HEX_COLOR_LONG_LEN)
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        Some(format!("#{hex}"))
    } else {
        None
    }
}

fn sanitize_size_token(raw: Option<String>) -> Option<String> {
    match raw.as_deref().map(str::trim) {
        Some("sm") => Some("sm".to_string()),
        Some("md") => Some("md".to_string()),
        Some("lg") => Some("lg".to_string()),
        _ => None,
    }
}

fn sanitize_node_style(raw: Option<OutlineNodeStyle>) -> Option<OutlineNodeStyle> {
    let style = raw?;
    let cleaned = OutlineNodeStyle {
        border_color: sanitize_hex_color_opt(style.border_color),
        bg_color: sanitize_hex_color_opt(style.bg_color),
        text_color: sanitize_hex_color_opt(style.text_color),
        font_size: sanitize_size_token(style.font_size),
        card_size: sanitize_size_token(style.card_size),
        x: style.x.map(|v| v.clamp(FREE_COORD_MIN, FREE_COORD_MAX)),
        y: style.y.map(|v| v.clamp(FREE_COORD_MIN, FREE_COORD_MAX)),
    };
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineNode {
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
    #[serde(default = "default_node_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub collapsed: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<OutlineNodeStyle>,
    #[serde(default)]
    pub children: Vec<OutlineNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineDocument {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_style: Option<OutlineNodeStyle>,
    #[serde(default)]
    pub nodes: Vec<OutlineNode>,
}

#[derive(Debug, Clone)]
struct ResolvedPageTarget {
    node_id: String,
    section_name: String,
    page_rel: String,
    title: String,
    note: String,
    assets: Vec<String>,
    children: Vec<OutlineNode>,
}

pub fn normalize_outline_page_path(root: &Path, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err("ページパスが空です。".into());
    }
    if trimmed.chars().any(char::is_control)
        || trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains(':')
    {
        return Err(format!("不正なページパスです: {raw}"));
    }
    let config = read_config(root);
    let clean_docs = normalize_rel_path(&config.docs);
    let mut clean = trimmed
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string();
    if !clean_docs.is_empty() && clean_docs != "." {
        if let Some(stripped) = clean.strip_prefix(&format!("{clean_docs}/")) {
            clean = stripped.to_string();
        }
    }
    if clean.is_empty() {
        return Err("ページのファイル名を指定してください。".into());
    }
    if !Path::new(&clean)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        clean.push_str(".md");
    }
    for part in Path::new(&clean).components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return Err(format!("原稿フォルダー外のページパスは指定できません: {raw}"));
        }
    }
    // Validate resolution inside project docs directory (strip Windows \\?\ verbatim prefix
    // so forward-slash subpaths resolve cleanly on Windows).
    let clean_root = crate::platform::strip_windows_verbatim(root);
    let docs_root = crate::platform::strip_windows_verbatim(&project_path(&clean_root, &config.docs)?);
    let _ = project_path(&docs_root, &clean)?;
    Ok(clean)
}

fn sanitize_node(
    root: &Path,
    mut node: OutlineNode,
    seen_ids: &mut BTreeSet<String>,
    counter: &mut usize,
    inside_page: bool,
) -> Result<OutlineNode, String> {
    *counter += 1;
    let candidate_id = node.id.trim().to_string();
    let id = if candidate_id.is_empty()
        || candidate_id.chars().any(char::is_control)
        || seen_ids.contains(&candidate_id)
    {
        let mut next = format!("node-{counter}");
        while seen_ids.contains(&next) {
            *counter += 1;
            next = format!("node-{counter}");
        }
        next
    } else {
        candidate_id
    };
    seen_ids.insert(id.clone());

    let title = node
        .title
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let title = if title.is_empty() {
        "無題の項目".to_string()
    } else {
        title
    };
    let note = node.note.replace("\r\n", "\n").trim().to_string();

    let mut kind = match node.kind.trim() {
        "section" | "page" | "heading" | "point" => node.kind.trim().to_string(),
        _ => {
            if inside_page {
                "heading".to_string()
            } else if node.page.as_deref().is_some_and(|p| !p.trim().is_empty()) {
                "page".to_string()
            } else {
                "heading".to_string()
            }
        }
    };

    let mut page = match node.page.take() {
        Some(raw) if !raw.trim().is_empty() => Some(normalize_outline_page_path(root, &raw)?),
        _ => None,
    };

    if inside_page {
        // Pages cannot be nested inside another page; demote nested page markers to headings.
        page = None;
        if kind == "page" || kind == "section" {
            kind = "heading".to_string();
        }
    } else if page.is_some() {
        kind = "page".to_string();
    }

    let child_inside_page = inside_page || kind == "page";
    let mut children = Vec::with_capacity(node.children.len());
    for child in node.children {
        children.push(sanitize_node(
            root,
            child,
            seen_ids,
            counter,
            child_inside_page,
        )?);
    }

    let status = match node.status.trim() {
        "todo" | "draft" | "review" | "done" => node.status.trim().to_string(),
        _ => String::new(),
    };
    let mut seen_assets = BTreeSet::new();
    let assets: Vec<String> = node
        .assets
        .into_iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty() && seen_assets.insert(a.clone()))
        .collect();

    let mut seen_tags = BTreeSet::new();
    let tags: Vec<String> = node
        .tags
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty() && t.len() <= MAX_TAG_LENGTH && seen_tags.insert(t.clone()))
        .collect();

    Ok(OutlineNode {
        id,
        title,
        note,
        kind,
        page,
        collapsed: node.collapsed,
        status,
        assets,
        tags,
        style: sanitize_node_style(node.style),
        children,
    })
}

pub fn sanitize_document(root: &Path, mut doc: OutlineDocument) -> Result<OutlineDocument, String> {
    let config = read_config(root);
    let default_title = if config.mkdocs.site_name.trim().is_empty() {
        "マニュアル".to_string()
    } else {
        config.mkdocs.site_name.trim().to_string()
    };
    let title = doc.title.trim();
    doc.title = if title.is_empty() {
        default_title
    } else {
        title.lines().collect::<Vec<_>>().join(" ")
    };
    doc.version = 1;
    doc.root_style = sanitize_node_style(doc.root_style);
    let mut seen_ids = BTreeSet::new();
    let mut counter = 0usize;
    let mut clean_nodes = Vec::with_capacity(doc.nodes.len());
    for node in doc.nodes {
        clean_nodes.push(sanitize_node(
            root,
            node,
            &mut seen_ids,
            &mut counter,
            false,
        )?);
    }
    doc.nodes = clean_nodes;
    if doc.updated_at.trim().is_empty() {
        doc.updated_at = utc_now();
    }
    Ok(doc)
}

fn extract_first_h1(content: &str) -> Option<String> {
    let fences = get_code_block_ranges(content);
    let mut offset = 0usize;
    for line in content.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]).trim();
        if !is_inside_ranges(&(offset..offset + line.len()), &fences) {
            if let Some(rest) = trimmed.strip_prefix("# ") {
                let heading = rest.trim().trim_end_matches('#').trim();
                if !heading.is_empty() {
                    return Some(heading.to_string());
                }
            }
        }
        offset += line.len();
    }
    None
}

fn extract_heading_positions(content: &str) -> Vec<Value> {
    let fences = get_code_block_ranges(content);
    let mut positions = Vec::new();
    let mut offset = 0usize;
    for line in content.split_inclusive('\n') {
        let inside_fence = is_inside_ranges(&(offset..offset + line.len()), &fences);
        if !inside_fence {
            let line_no_eol = line.trim_end_matches(&['\r', '\n'][..]);
            let trimmed = line_no_eol.trim();
            let hashes = trimmed.chars().take_while(|&c| c == '#').count();
            if (1..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ') {
                let label = trimmed[hashes..].trim().trim_end_matches('#').trim();
                if !label.is_empty() {
                    positions.push(json!({
                        "title": label,
                        "level": hashes,
                        "start": offset,
                        "heading_end": offset + line_no_eol.len(),
                    }));
                }
            }
        }
        offset += line.len();
    }
    positions
}

fn collect_page_states(root: &Path) -> BTreeMap<String, Value> {
    fn collect_headings(nodes: &[OutlineNode], titles: &mut Vec<String>) {
        for node in nodes {
            titles.push(node.title.clone());
            collect_headings(&node.children, titles);
        }
    }

    let config = read_config(root);
    let clean_docs = normalize_rel_path(&config.docs);
    let mut states = BTreeMap::new();
    for (name, path) in collect_target_markdown_files(root, &config) {
        let rel = if !clean_docs.is_empty() && clean_docs != "." {
            name.strip_prefix(&format!("{clean_docs}/"))
                .unwrap_or(&name)
                .to_string()
        } else {
            name
        };
        if let Ok(raw) = fs::read_to_string(&path) {
            let clean = crate::legacy_ai::plain_markdown(&raw, None);
            let title = extract_first_h1(&clean).unwrap_or_default();
            let mut headings = Vec::new();
            let mut counter = 0;
            collect_headings(&parse_markdown_headings_into_tree(&clean, &mut counter), &mut headings);
            let heading_positions = extract_heading_positions(&raw);
            states.insert(
                rel,
                json!({
                    "exists": true,
                    "char_count": clean.chars().count(),
                    "title": title,
                    "headings": headings,
                    "heading_positions": heading_positions,
                }),
            );
        }
    }
    states
}

pub fn read_outline(root: &Path) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);
    let outline_path = project_path(root, OUTLINE_REL_PATH)?;
    let page_states = collect_page_states(root);
    let existing_page_count = page_states.len();

    let (exists, document) = if outline_path.is_file() {
        let bytes = fs::read(&outline_path)
            .map_err(|e| format!("アウトラインファイルを読み込めません: {e}"))?;
        let parsed: OutlineDocument = serde_json::from_slice(&bytes)
            .map_err(|e| format!("アウトラインファイルの形式が不正です: {e}"))?;
        (true, sanitize_document(root, parsed)?)
    } else {
        let title = if config.mkdocs.site_name.trim().is_empty() {
            root.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("マニュアル")
                .to_string()
        } else {
            config.mkdocs.site_name.clone()
        };
        (
            false,
            OutlineDocument {
                version: 1,
                title,
                updated_at: String::new(),
                root_style: None,
                nodes: Vec::new(),
            },
        )
    };

    Ok(json!({
        "exists": exists,
        "outline": document,
        "existing_page_count": existing_page_count,
        "page_states": page_states,
    }))
}

fn nav_entries_from_outline(root: &Path, doc: &OutlineDocument) -> Vec<NavEntry> {
    let config = read_config(root);
    let clean_docs = normalize_rel_path(&config.docs);
    let to_nav_page = |rel: &str| -> String {
        if clean_docs.is_empty() || clean_docs == "." {
            rel.to_string()
        } else {
            format!("{clean_docs}/{rel}")
        }
    };
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for top in &doc.nodes {
        if top.kind == "page" {
            if let Some(ref rel) = top.page {
                let nav_page = to_nav_page(rel);
                if seen.insert(nav_page.clone()) {
                    entries.push(NavEntry {
                        page: nav_page,
                        title: top.title.clone(),
                        section: String::new(),
                        hidden: false,
                    });
                }
            }
        } else {
            let section_name = if top.kind == "section" {
                top.title.clone()
            } else {
                String::new()
            };
            collect_section_pages(&top.children, &section_name, &to_nav_page, &mut seen, &mut entries);
        }
    }
    entries
}

fn collect_section_pages(
    nodes: &[OutlineNode],
    section: &str,
    to_nav_page: &dyn Fn(&str) -> String,
    seen: &mut BTreeSet<String>,
    out: &mut Vec<NavEntry>,
) {
    for node in nodes {
        if node.kind == "page" {
            if let Some(ref rel) = node.page {
                let nav_page = to_nav_page(rel);
                if seen.insert(nav_page.clone()) {
                    out.push(NavEntry {
                        page: nav_page,
                        title: node.title.clone(),
                        section: section.to_string(),
                        hidden: false,
                    });
                }
            }
        } else {
            let next_section = if node.kind == "section" {
                node.title.as_str()
            } else {
                section
            };
            collect_section_pages(&node.children, next_section, to_nav_page, seen, out);
        }
    }
}

pub fn save_outline(root: &Path, mut doc: OutlineDocument, sync_nav: bool) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    doc.updated_at = utc_now();
    let clean = sanitize_document(root, doc)?;

    {
        let _lock = crate::workflow::resource_lock(root, OUTLINE_REL_PATH)?;
        let path = project_path(root, OUTLINE_REL_PATH)?;
        let parent = path
            .parent()
            .ok_or("アウトライン保存先フォルダーを取得できません。")?;
        fs::create_dir_all(parent)
            .map_err(|e| format!("保存先フォルダーを作成できません: {e}"))?;
        let payload = serde_json::to_vec_pretty(&clean)
            .map_err(|e| format!("アウトラインのシリアライズに失敗しました: {e}"))?;
        let mut temp = NamedTempFile::new_in(parent)
            .map_err(|e| format!("一時ファイルを作成できません: {e}"))?;
        temp.write_all(&payload)
            .map_err(|e| format!("アウトラインを書き込めません: {e}"))?;
        temp.as_file()
            .sync_all()
            .map_err(|e| format!("アウトラインの同期に失敗しました: {e}"))?;
        temp.persist(&path)
            .map_err(|e| format!("アウトラインの保存に失敗しました: {e}"))?;
    }

    let mut synced_nav_count = 0usize;
    if sync_nav {
        let nav_entries = nav_entries_from_outline(root, &clean);
        if !nav_entries.is_empty() {
            let _nav_lock = crate::workflow::resource_lock(root, "manual_setting.json")?;
            let saved = crate::config::save_publication_nav(root, &nav_entries, None)?;
            synced_nav_count = saved.len();
        }
    }

    Ok(json!({
        "saved": true,
        "outline": clean,
        "synced_nav_count": synced_nav_count,
        "page_states": collect_page_states(root),
    }))
}

fn parse_markdown_headings_into_tree(content: &str, counter: &mut usize) -> Vec<OutlineNode> {
    let fences = get_code_block_ranges(content);
    let mut raw_sections: Vec<(usize, String, Vec<String>)> = Vec::new();
    let mut offset = 0usize;
    let mut current_idx: Option<usize> = None;

    for line in content.split_inclusive('\n') {
        let inside_fence = is_inside_ranges(&(offset..offset + line.len()), &fences);
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]).trim();
        if !inside_fence {
            let hashes = trimmed.chars().take_while(|&c| c == '#').count();
            if (2..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ') {
                let label = trimmed[hashes..].trim().trim_end_matches('#').trim();
                if !label.is_empty() {
                    raw_sections.push((hashes, label.to_string(), Vec::new()));
                    current_idx = Some(raw_sections.len() - 1);
                    offset += line.len();
                    continue;
                }
            } else if hashes == 1 && trimmed.starts_with("# ") {
                current_idx = None;
                offset += line.len();
                continue;
            }
        }
        if !inside_fence {
            if let Some(idx) = current_idx {
                if !trimmed.is_empty() && !trimmed.starts_with("<!--") {
                    raw_sections[idx].2.push(trimmed.to_string());
                }
            }
        }
        offset += line.len();
    }

    // Build nested hierarchy from heading levels (2..=6).
    let mut stack: Vec<(usize, OutlineNode)> = Vec::new();
    let mut roots: Vec<OutlineNode> = Vec::new();

    for (level, label, body_lines) in raw_sections {
        *counter += 1;
        let summary_note = summarize_section_lines(&body_lines);
        let node = OutlineNode {
            id: format!("node-{counter}"),
            title: label,
            note: summary_note,
            kind: "heading".to_string(),
            page: None,
            collapsed: false,
            status: String::new(),
            assets: Vec::new(),
            tags: Vec::new(),
            style: None,
            children: Vec::new(),
        };
        while let Some((top_level, _)) = stack.last() {
            if *top_level >= level {
                let (_, finished) = stack.pop().unwrap();
                if let Some((_, parent)) = stack.last_mut() {
                    parent.children.push(finished);
                } else {
                    roots.push(finished);
                }
            } else {
                break;
            }
        }
        stack.push((level, node));
    }

    while let Some((_, finished)) = stack.pop() {
        if let Some((_, parent)) = stack.last_mut() {
            parent.children.push(finished);
        } else {
            roots.push(finished);
        }
    }
    roots
}

fn summarize_section_lines(lines: &[String]) -> String {
    let mut points = Vec::new();
    for line in lines.iter().take(6) {
        let clean = line
            .trim_start_matches(&['-', '*', '+'][..])
            .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
            .trim();
        if clean.is_empty() || clean.starts_with('|') || clean.starts_with("![") {
            continue;
        }
        points.push(clean.chars().take(80).collect::<String>());
        if points.len() >= 3 {
            break;
        }
    }
    points.join("\n")
}

pub fn import_existing_outline(root: &Path) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);
    let clean_docs = normalize_rel_path(&config.docs);
    let all_files = collect_target_markdown_files(root, &config);
    if all_files.is_empty() {
        return Err("取り込める既存の Markdown 原稿がありません。".into());
    }

    let mut file_map = BTreeMap::new();
    for (name, path) in all_files {
        let rel = if !clean_docs.is_empty() && clean_docs != "." {
            name.strip_prefix(&format!("{clean_docs}/"))
                .unwrap_or(&name)
                .to_string()
        } else {
            name
        };
        file_map.insert(rel, path);
    }

    let mut counter = 0usize;
    let mut nodes: Vec<OutlineNode> = Vec::new();
    let mut used = BTreeSet::new();

    let make_page_node = |rel: &str,
                          title_override: Option<&str>,
                          path: &Path,
                          counter: &mut usize|
     -> Result<OutlineNode, String> {
        let raw = fs::read_to_string(path)
            .map_err(|e| format!("原稿を読み込めません ({rel}): {e}"))?;
        let clean = crate::legacy_ai::plain_markdown(&raw, None);
        let default_title = extract_first_h1(&clean).unwrap_or_else(|| {
            Path::new(rel)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(rel)
                .to_string()
        });
        let title = title_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(default_title);
        *counter += 1;
        let id = format!("node-{counter}");
        let children = parse_markdown_headings_into_tree(&clean, counter);
        Ok(OutlineNode {
            id,
            title,
            note: String::new(),
            kind: "page".to_string(),
            page: Some(rel.to_string()),
            collapsed: false,
            status: String::new(),
            assets: Vec::new(),
            tags: Vec::new(),
            style: None,
            children,
        })
    };

    // Respect mkdocs.nav order and sections first.
    for entry in &config.mkdocs.nav {
        if entry.hidden {
            continue;
        }
        let clean_entry = normalize_rel_path(&entry.page);
        let rel = if !clean_docs.is_empty() && clean_docs != "." {
            clean_entry
                .strip_prefix(&format!("{clean_docs}/"))
                .unwrap_or(&clean_entry)
                .to_string()
        } else {
            clean_entry
        };
        let Some(path) = file_map.get(&rel) else {
            continue;
        };
        if !used.insert(rel.clone()) {
            continue;
        }
        let page_node = make_page_node(&rel, Some(&entry.title), path, &mut counter)?;
        let sec = entry.section.trim();
        if sec.is_empty() {
            nodes.push(page_node);
        } else if let Some(existing_sec) = nodes
            .iter_mut()
            .find(|n| n.kind == "section" && n.title == sec)
        {
            existing_sec.children.push(page_node);
        } else {
            counter += 1;
            nodes.push(OutlineNode {
                id: format!("node-{counter}"),
                title: sec.to_string(),
                note: String::new(),
                kind: "section".to_string(),
                page: None,
                collapsed: false,
                status: String::new(),
                assets: Vec::new(),
                tags: Vec::new(),
                style: None,
                children: vec![page_node],
            });
        }
    }

    // Append remaining files (index.md first if not yet added).
    let mut remaining: Vec<String> = file_map
        .keys()
        .filter(|k| !used.contains(*k))
        .cloned()
        .collect();
    remaining.sort_by(|a, b| {
        let a_idx = a == "index.md" || a == "README.md";
        let b_idx = b == "index.md" || b == "README.md";
        b_idx.cmp(&a_idx).then_with(|| a.cmp(b))
    });
    for rel in remaining {
        if let Some(path) = file_map.get(&rel) {
            nodes.push(make_page_node(&rel, None, path, &mut counter)?);
        }
    }

    let doc = sanitize_document(
        root,
        OutlineDocument {
            version: 1,
            title: if config.mkdocs.site_name.trim().is_empty() {
                "マニュアル".to_string()
            } else {
                config.mkdocs.site_name.clone()
            },
            updated_at: utc_now(),
            root_style: None,
            nodes,
        },
    )?;

    Ok(json!({
        "outline": doc,
        "imported_pages": file_map.len(),
        "page_states": collect_page_states(root),
    }))
}

pub fn import_single_page_outline(root: &Path, page: &str) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let clean_rel = normalize_outline_page_path(root, page)?;
    let config = read_config(root);
    let clean_root = crate::platform::strip_windows_verbatim(root);
    let docs_root = crate::platform::strip_windows_verbatim(&project_path(&clean_root, &config.docs)?);
    let full_path = project_path(&docs_root, &clean_rel)?;
    if !full_path.is_file() {
        return Err(format!("指定された原稿ファイルが見つかりません: {clean_rel}"));
    }
    let raw = fs::read_to_string(&full_path)
        .map_err(|e| format!("原稿を読み込めません ({clean_rel}): {e}"))?;
    let clean = crate::legacy_ai::plain_markdown(&raw, None);
    let title = extract_first_h1(&clean).unwrap_or_else(|| {
        Path::new(&clean_rel)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&clean_rel)
            .to_string()
    });
    let mut counter = 0usize;
    let children = parse_markdown_headings_into_tree(&clean, &mut counter);
    Ok(json!({
        "page": clean_rel,
        "title": title,
        "children": children,
        "page_states": collect_page_states(root),
    }))
}

fn tpl_heading(id: &str, title: &str, note: &str) -> OutlineNode {
    OutlineNode {
        id: id.into(),
        title: title.into(),
        note: note.into(),
        kind: "heading".into(),
        page: None,
        collapsed: false,
        status: String::new(),
        assets: Vec::new(),
        tags: Vec::new(),
        style: None,
        children: Vec::new(),
    }
}

fn tpl_page(id: &str, title: &str, note: &str, page: &str, children: Vec<OutlineNode>) -> OutlineNode {
    OutlineNode {
        id: id.into(),
        title: title.into(),
        note: note.into(),
        kind: "page".into(),
        page: Some(page.into()),
        collapsed: false,
        status: "todo".into(),
        assets: Vec::new(),
        tags: Vec::new(),
        style: None,
        children,
    }
}

pub fn build_starter_template(root: &Path, topic: Option<&str>, preset: Option<&str>) -> Result<Value, String> {
    let config = read_config(root);
    let subject = topic
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let s = config.mkdocs.site_name.trim();
            (!s.is_empty()).then_some(s)
        })
        .unwrap_or("製品・アプリケーション");

    let (title, nodes) = match preset.unwrap_or("standard").trim() {
        "procedure" => (
            format!("{subject} 業務・操作手順書"),
            vec![
                tpl_page("node-1", "概要と対象業務", &format!("{subject}を用いた業務の目的・対象者・全体フロー"), "index.md", vec![
                    tpl_heading("node-2", "この手順書の対象範囲", "対象業務、想定読者、前提となる権限"),
                    tpl_heading("node-3", "業務フロー全体像", "開始から完了までのステップ一覧"),
                ]),
                tpl_page("node-4", "事前準備と確認事項", "作業開始前に必要な環境・データ・ログイン確認", "preparation.md", vec![
                    tpl_heading("node-5", "必要な環境・アカウント", "対応ブラウザ、アクセス権限、準備ファイル"),
                    tpl_heading("node-6", "作業前チェックリスト", "開始前に確認すべき項目"),
                ]),
                tpl_page("node-7", "日常の操作手順", "定常業務の具体的な操作ステップ", "operations.md", vec![
                    tpl_heading("node-8", "基本タスクの実行", "画面操作の番号付きステップと期待結果"),
                    tpl_heading("node-9", "保存・出力・承認フロー", "成果物の確認と引き継ぎ方法"),
                ]),
                tpl_page("node-10", "例外処理・エラー対応", "想定外の状況やエラー発生時の復旧手順", "exceptions.md", vec![
                    tpl_heading("node-11", "よくあるエラーと対処", "エラーメッセージ別の原因と復旧手順"),
                    tpl_heading("node-12", "エスカレーション窓口", "解決しない場合の連絡先と共有情報"),
                ]),
            ],
        ),
        "admin" => (
            format!("{subject} 管理者・運用ガイド"),
            vec![
                tpl_page("node-1", "システム構成と動作要件", &format!("{subject}のアーキテクチャと導入要件"), "index.md", vec![
                    tpl_heading("node-2", "システム構成図", "サーバー・クライアント・外部連携の構成"),
                    tpl_heading("node-3", "推奨スペックとネットワーク要件", "OS、メモリ、ポート、プロキシ設定"),
                ]),
                tpl_page("node-4", "インストールと初期構築", "環境構築から疎通確認までの手順", "setup.md", vec![
                    tpl_heading("node-5", "インストール手順", "パッケージ導入と設定ファイルの配置"),
                    tpl_heading("node-6", "初期設定と動作確認", "起動確認と疎通テスト手順"),
                ]),
                tpl_page("node-7", "ユーザー・権限・セキュリティ管理", "アカウント管理とアクセス制御", "security.md", vec![
                    tpl_heading("node-8", "ロールと権限設計", "管理者・一般ユーザー等の権限一覧"),
                    tpl_heading("node-9", "認証・監査ログ設定", "SSOやログ出力・保管ポリシー"),
                ]),
                tpl_page("node-10", "バックアップと保守運用", "定期メンテナンス、アップデート、障害復旧", "maintenance.md", vec![
                    tpl_heading("node-11", "バックアップとリストア", "対象データ、頻度、復元手順"),
                    tpl_heading("node-12", "バージョンアップと障害対応", "更新手順と切り戻し方法"),
                ]),
            ],
        ),
        "faq" => (
            format!("{subject} FAQ・リファレンス集"),
            vec![
                tpl_page("node-1", "クイックリファレンス", &format!("{subject}の主要画面・用語・ショートカット早見表"), "index.md", vec![
                    tpl_heading("node-2", "画面・機能一覧", "各機能の役割と詳細ページへのリンク"),
                    tpl_heading("node-3", "キーボードショートカット・用語集", "よく使う操作と専門用語の解説"),
                ]),
                tpl_page("node-4", "よくある質問（FAQ）", "導入・操作・ライセンス等に関するQ&A", "faq.md", vec![
                    tpl_heading("node-5", "導入・設定に関する質問", "環境移行や設定変更の疑問"),
                    tpl_heading("node-6", "日常操作に関する質問", "データ編集・共有・出力の疑問"),
                ]),
                tpl_page("node-7", "設定項目リファレンス", "各設定値の意味とデフォルト値の一覧", "settings-reference.md", vec![
                    tpl_heading("node-8", "基本設定項目", "一般・表示・通知などの設定一覧"),
                    tpl_heading("node-9", "詳細・連携設定", "外部サービスや高度なオプション"),
                ]),
                tpl_page("node-10", "エラーコード・トラブルシューティング", "症状・エラーコード別の原因と対処", "troubleshooting.md", vec![
                    tpl_heading("node-11", "エラーメッセージ一覧", "代表的なエラーの原因と対処法"),
                    tpl_heading("node-12", "ログ取得と問い合わせ手順", "サポートへ報告する際に添付する情報"),
                ]),
            ],
        ),
        _ => (
            format!("{subject} 利用マニュアル"),
            vec![
                tpl_page("node-1", "はじめに・全体像", &format!("{subject}の目的、対象読者、全体の流れを簡潔に案内する"), "index.md", vec![
                    tpl_heading("node-2", "概要と主な特徴", "解決できる課題と主要な機能一覧"),
                    tpl_heading("node-3", "基本ワークフロー", "導入から日常利用までの流れを図解またはステップで示す"),
                ]),
                tpl_page("node-4", "導入とクイックスタート", "初めて使う人が最初の操作を完了するまでの手順", "getting-started.md", vec![
                    tpl_heading("node-5", "前提条件・準備", "動作環境、必要な権限やインストール手順"),
                    tpl_heading("node-6", "最初の基本操作", "起動から最初の成果確認までの番号付きステップ"),
                ]),
                tpl_page("node-7", "主要機能の使い方", "日常業務で使う中心機能をタスク別に解説する", "guide.md", vec![
                    tpl_heading("node-8", "画面構成と各部の名称", "メイン画面のエリアごとの役割"),
                    tpl_heading("node-9", "基本タスクの手順", "作成・編集・保存・出力の一連の操作"),
                ]),
                tpl_page("node-10", "困ったときは（FAQ・トラブルシューティング）", "よくあるエラーと原因・対処方法", "troubleshooting.md", vec![
                    tpl_heading("node-11", "よくある質問", "設定変更やデータの扱いに関する疑問"),
                    tpl_heading("node-12", "エラー発生時の確認ポイント", "症状別の確認手順と復旧方法"),
                ]),
            ],
        ),
    };

    let doc = sanitize_document(
        root,
        OutlineDocument {
            version: 1,
            title,
            updated_at: utc_now(),
            root_style: None,
            nodes,
        },
    )?;

    Ok(json!({
        "outline": doc,
        "page_states": collect_page_states(root),
    }))
}

fn ensure_ai_configured(config: &crate::config::ManualConfig) -> Result<(), String> {
    if config.connection_type == "none" {
        return Err(
            "AI接続が未設定です。「設定 → 文章・図の生成」でAI接続を設定するか、テンプレート作成・見出し骨格出力を利用してください。"
                .into(),
        );
    }
    Ok(())
}

fn find_node_by_id<'a>(nodes: &'a [OutlineNode], id: &str) -> Option<&'a OutlineNode> {
    for node in nodes {
        if node.id == id {
            return Some(node);
        }
        if let Some(found) = find_node_by_id(&node.children, id) {
            return Some(found);
        }
    }
    None
}

pub fn collect_outline_context(root: &Path, query: Option<&str>) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);
    let brief = crate::config::read_brief(root).unwrap_or_default();
    let app_context = crate::context::build_application_context(root);
    let glossary_hint = crate::glossary::prompt_section(root, query.unwrap_or(""));
    let current = read_outline(root)?;
    Ok(json!({
        "site_name": config.mkdocs.site_name,
        "docs_dir": config.docs,
        "brief": brief,
        "application_context": app_context.prompt_summary,
        "glossary": glossary_hint,
        "current_outline": current["outline"],
        "existing_page_count": current["existing_page_count"],
        "page_states": current["page_states"],
    }))
}

pub fn save_outline_from_mcp(
    root: &Path,
    title: &str,
    raw_nodes: &[Value],
    sync_nav: bool,
) -> Result<Value, String> {
    if raw_nodes.is_empty() {
        return Err("nodes には1件以上の項目を指定してください。".into());
    }
    let mut converted: Vec<OutlineNode> = raw_nodes
        .iter()
        .map(|n| convert_ai_node(n, false))
        .collect();
    ensure_default_pages_on_top_nodes(root, &mut converted)?;
    let doc = OutlineDocument {
        version: 1,
        title: title.to_string(),
        updated_at: utc_now(),
        root_style: None,
        nodes: converted,
    };
    save_outline(root, doc, sync_nav)
}

pub fn add_children_from_mcp(
    root: &Path,
    target_id: &str,
    raw_children: &[Value],
) -> Result<Value, String> {
    if raw_children.is_empty() {
        return Err("children には1件以上の項目を指定してください。".into());
    }
    let loaded = read_outline(root)?;
    let mut doc: OutlineDocument = serde_json::from_value(loaded["outline"].clone())
        .map_err(|e| format!("アウトラインを読み込めません: {e}"))?;
    let target_inside_page = {
        let target = find_node_by_id(&doc.nodes, target_id)
            .ok_or("指定された target_id のアウトライン項目が見つかりません。")?;
        target.kind == "page" || target.page.is_some() || target.kind == "heading"
    };
    let mut seen = BTreeSet::new();
    collect_existing_ids(&doc.nodes, &mut seen);
    let mut counter = seen.len() + 1;
    let mut children = Vec::with_capacity(raw_children.len());
    for item in raw_children {
        let converted = convert_ai_node(item, target_inside_page);
        children.push(sanitize_node(
            root,
            converted,
            &mut seen,
            &mut counter,
            target_inside_page,
        )?);
    }

    fn push_into(nodes: &mut [OutlineNode], tid: &str, additions: &[OutlineNode]) -> bool {
        for node in nodes.iter_mut() {
            if node.id == tid {
                node.collapsed = false;
                node.children.extend(additions.iter().cloned());
                return true;
            }
            if push_into(&mut node.children, tid, additions) {
                return true;
            }
        }
        false
    }

    if !push_into(&mut doc.nodes, target_id, &children) {
        return Err("指定された target_id のアウトライン項目が見つかりません。".into());
    }
    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "added_count": children.len(),
        "target_id": target_id,
        "children": children,
        "outline": saved["outline"],
    }))
}

fn normalize_mindmap_kind(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "section" | "theme" | "テーマ" => "section",
        "page" | "topic" | "トピック" => "page",
        "point" | "memo" | "メモ" => "point",
        _ => "heading",
    }
}

fn parse_mindmap_style(val: &Value) -> Option<OutlineNodeStyle> {
    if val.is_null() {
        return None;
    }
    serde_json::from_value::<OutlineNodeStyle>(val.clone())
        .ok()
        .and_then(|s| sanitize_node_style(Some(s)))
}

fn merge_appearance_keeping_pos(
    existing: Option<OutlineNodeStyle>,
    incoming: Option<OutlineNodeStyle>,
) -> Option<OutlineNodeStyle> {
    let x = existing.as_ref().and_then(|s| s.x);
    let y = existing.as_ref().and_then(|s| s.y);
    sanitize_node_style(Some(OutlineNodeStyle {
        border_color: incoming.as_ref().and_then(|s| s.border_color.clone()),
        bg_color: incoming.as_ref().and_then(|s| s.bg_color.clone()),
        text_color: incoming.as_ref().and_then(|s| s.text_color.clone()),
        font_size: incoming.as_ref().and_then(|s| s.font_size.clone()),
        card_size: incoming.as_ref().and_then(|s| s.card_size.clone()),
        x,
        y,
    }))
}

fn patch_mindmap_style(
    existing: Option<OutlineNodeStyle>,
    patch_val: &Value,
) -> Option<OutlineNodeStyle> {
    let Some(obj) = patch_val.as_object() else {
        return existing;
    };
    let mut base = existing.unwrap_or_default();
    if let Some(v) = obj.get("border_color") {
        base.border_color = v.as_str().map(str::to_string);
    }
    if let Some(v) = obj.get("bg_color") {
        base.bg_color = v.as_str().map(str::to_string);
    }
    if let Some(v) = obj.get("text_color") {
        base.text_color = v.as_str().map(str::to_string);
    }
    if let Some(v) = obj.get("font_size") {
        base.font_size = v.as_str().map(str::to_string);
    }
    if let Some(v) = obj.get("card_size") {
        base.card_size = v.as_str().map(str::to_string);
    }
    if let Some(v) = obj.get("x") {
        base.x = v.as_i64().map(|n| n as i32);
    }
    if let Some(v) = obj.get("y") {
        base.y = v.as_i64().map(|n| n as i32);
    }
    sanitize_node_style(Some(base))
}

fn convert_mindmap_node(raw: &Value) -> OutlineNode {
    let id = raw["id"].as_str().unwrap_or("").trim().to_string();
    let title = raw["title"].as_str().unwrap_or("").trim().to_string();
    let note = raw["note"].as_str().unwrap_or("").trim().to_string();
    let kind = normalize_mindmap_kind(raw["kind"].as_str().unwrap_or("topic")).to_string();
    let status = raw["status"].as_str().unwrap_or("").trim().to_string();
    let collapsed = raw["collapsed"].as_bool().unwrap_or(false);
    let tags = raw["tags"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let style = parse_mindmap_style(&raw["style"]);
    let children = raw["children"]
        .as_array()
        .map(|arr| arr.iter().map(convert_mindmap_node).collect())
        .unwrap_or_default();
    OutlineNode {
        id,
        title,
        note,
        kind,
        page: None,
        collapsed,
        status,
        assets: Vec::new(),
        tags,
        style,
        children,
    }
}

fn load_outline_doc(root: &Path) -> Result<OutlineDocument, String> {
    let loaded = read_outline(root)?;
    serde_json::from_value(loaded["outline"].clone())
        .map_err(|e| format!("マインドマップを読み込めません: {e}"))
}

fn find_node_mut<'a>(nodes: &'a mut [OutlineNode], id: &str) -> Option<&'a mut OutlineNode> {
    for node in nodes.iter_mut() {
        if node.id == id {
            return Some(node);
        }
        if let Some(found) = find_node_mut(&mut node.children, id) {
            return Some(found);
        }
    }
    None
}

fn contains_node_id(node: &OutlineNode, target_id: &str) -> bool {
    if node.id == target_id {
        return true;
    }
    node.children.iter().any(|c| contains_node_id(c, target_id))
}

fn remove_node_by_id(nodes: &mut Vec<OutlineNode>, id: &str) -> Option<OutlineNode> {
    if let Some(idx) = nodes.iter().position(|n| n.id == id) {
        return Some(nodes.remove(idx));
    }
    for node in nodes.iter_mut() {
        if let Some(removed) = remove_node_by_id(&mut node.children, id) {
            return Some(removed);
        }
    }
    None
}

fn insert_node_relative(
    nodes: &mut Vec<OutlineNode>,
    target_id: &str,
    position: &str,
    moving: OutlineNode,
) -> Result<(), OutlineNode> {
    if let Some(idx) = nodes.iter().position(|n| n.id == target_id) {
        match position {
            "before" => nodes.insert(idx, moving),
            "after" => nodes.insert(idx + 1, moving),
            _ => {
                nodes[idx].collapsed = false;
                nodes[idx].children.push(moving);
            }
        }
        return Ok(());
    }
    let mut pending = Some(moving);
    for node in nodes.iter_mut() {
        let item = pending.take().unwrap();
        match insert_node_relative(&mut node.children, target_id, position, item) {
            Ok(()) => return Ok(()),
            Err(returned) => pending = Some(returned),
        }
    }
    Err(pending.unwrap())
}

pub fn mindmap_save_from_mcp(
    root: &Path,
    title: &str,
    raw_root_style: &Value,
    raw_nodes: &[Value],
) -> Result<Value, String> {
    let nodes: Vec<OutlineNode> = raw_nodes.iter().map(convert_mindmap_node).collect();
    let doc = OutlineDocument {
        version: 1,
        title: title.to_string(),
        updated_at: utc_now(),
        root_style: parse_mindmap_style(raw_root_style),
        nodes,
    };
    save_outline(root, doc, false)
}

pub fn mindmap_add_nodes_from_mcp(
    root: &Path,
    parent_id: Option<&str>,
    raw_nodes: &[Value],
) -> Result<Value, String> {
    if raw_nodes.is_empty() {
        return Err("nodes には1件以上のノードを指定してください。".into());
    }
    let mut doc = load_outline_doc(root)?;
    let mut seen = BTreeSet::new();
    collect_existing_ids(&doc.nodes, &mut seen);
    let mut counter = seen.len() + 1;
    let mut created = Vec::with_capacity(raw_nodes.len());
    for raw in raw_nodes {
        let converted = convert_mindmap_node(raw);
        created.push(sanitize_node(root, converted, &mut seen, &mut counter, false)?);
    }

    let pid = parent_id.map(str::trim).filter(|s| !s.is_empty() && *s != "root");
    if let Some(target_id) = pid {
        let target = find_node_mut(&mut doc.nodes, target_id)
            .ok_or("指定された parent_id のノードが見つかりません。")?;
        target.collapsed = false;
        target.children.extend(created.iter().cloned());
    } else {
        doc.nodes.extend(created.iter().cloned());
    }

    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "added_count": created.len(),
        "parent_id": pid.unwrap_or("root"),
        "added_nodes": created,
        "outline": saved["outline"],
    }))
}

pub fn mindmap_update_node_from_mcp(root: &Path, request: &Value) -> Result<Value, String> {
    let node_id = request["node_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("node_id を指定してください。")?;
    let mut doc = load_outline_doc(root)?;

    if node_id == "root" {
        if let Some(title) = request["title"].as_str() {
            doc.title = title.to_string();
        }
        if request["reset_style"].as_bool() == Some(true) {
            doc.root_style = merge_appearance_keeping_pos(doc.root_style, None);
        } else if request.get("style").is_some() {
            doc.root_style = patch_mindmap_style(doc.root_style, &request["style"]);
        }
        let saved = save_outline(root, doc, false)?;
        return Ok(json!({
            "updated_id": "root",
            "outline": saved["outline"],
        }));
    }

    let target = find_node_mut(&mut doc.nodes, node_id)
        .ok_or("指定された node_id のノードが見つかりません。")?;

    if let Some(title) = request["title"].as_str() {
        target.title = title.to_string();
    }
    if let Some(note) = request["note"].as_str() {
        target.note = note.to_string();
    }
    if let Some(kind) = request["kind"].as_str() {
        target.kind = normalize_mindmap_kind(kind).to_string();
    }
    if let Some(status) = request["status"].as_str() {
        target.status = status.trim().to_string();
    }
    if let Some(collapsed) = request["collapsed"].as_bool() {
        target.collapsed = collapsed;
    }
    if let Some(tags_arr) = request["tags"].as_array() {
        target.tags = tags_arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect();
    }
    if let Some(add_arr) = request["add_tags"].as_array() {
        for v in add_arr.iter().filter_map(|v| v.as_str().map(str::trim)) {
            if !v.is_empty() && !target.tags.iter().any(|t| t == v) {
                target.tags.push(v.to_string());
            }
        }
    }
    if let Some(rm_arr) = request["remove_tags"].as_array() {
        let rm_set: BTreeSet<&str> = rm_arr.iter().filter_map(|v| v.as_str().map(str::trim)).collect();
        target.tags.retain(|t| !rm_set.contains(t.as_str()));
    }
    if request["reset_style"].as_bool() == Some(true) {
        target.style = merge_appearance_keeping_pos(target.style.clone(), None);
    } else if request.get("style").is_some() {
        target.style = patch_mindmap_style(target.style.clone(), &request["style"]);
    }

    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "updated_id": node_id,
        "outline": saved["outline"],
    }))
}

pub fn mindmap_move_nodes_from_mcp(
    root: &Path,
    node_ids: &[String],
    target_id: &str,
    position: &str,
) -> Result<Value, String> {
    if node_ids.is_empty() {
        return Err("node_ids には1件以上のIDを指定してください。".into());
    }
    let pos = match position.trim() {
        "before" | "after" | "inside" => position.trim(),
        _ => "inside",
    };
    let mut doc = load_outline_doc(root)?;
    let target_trim = target_id.trim();
    if target_trim.is_empty() {
        return Err("target_id を指定してください（トップレベルへ移動する場合は \"root\"）。".into());
    }

    let mut moved_count = 0usize;
    let ordered: Vec<&String> = if pos == "after" {
        node_ids.iter().rev().collect()
    } else {
        node_ids.iter().collect()
    };

    for sid in ordered {
        let sid = sid.trim();
        if sid.is_empty() || sid == target_trim {
            continue;
        }
        let Some(node) = remove_node_by_id(&mut doc.nodes, sid) else {
            return Err(format!("移動元のノードが見つかりません: {sid}"));
        };
        if target_trim != "root" && contains_node_id(&node, target_trim) {
            return Err(format!("ノード {sid} を自身または配下のノード {target_trim} へ移動できません。"));
        }
        if target_trim == "root" {
            doc.nodes.push(node);
        } else if insert_node_relative(&mut doc.nodes, target_trim, pos, node).is_err() {
            return Err(format!("移動先のノードが見つかりません: {target_trim}"));
        }
        moved_count += 1;
    }

    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "moved_count": moved_count,
        "target_id": target_trim,
        "position": pos,
        "outline": saved["outline"],
    }))
}

pub fn mindmap_delete_nodes_from_mcp(root: &Path, node_ids: &[String]) -> Result<Value, String> {
    if node_ids.is_empty() {
        return Err("node_ids には1件以上のIDを指定してください。".into());
    }
    let mut doc = load_outline_doc(root)?;
    let mut deleted = Vec::new();
    for id in node_ids {
        let id = id.trim();
        if id.is_empty() || id == "root" {
            continue;
        }
        if remove_node_by_id(&mut doc.nodes, id).is_some() {
            deleted.push(id.to_string());
        }
    }
    if deleted.is_empty() {
        return Err("削除対象のノードが見つかりませんでした。".into());
    }
    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "deleted_ids": deleted,
        "outline": saved["outline"],
    }))
}

pub fn mindmap_style_by_kind_from_mcp(
    root: &Path,
    kind: &str,
    raw_style: &Value,
    reset: bool,
) -> Result<Value, String> {
    let mut doc = load_outline_doc(root)?;
    let incoming = if reset { None } else { parse_mindmap_style(raw_style) };
    let kind_trim = kind.trim().to_ascii_lowercase();
    let mut updated_count = 0usize;

    if kind_trim == "root" || kind_trim == "中心テーマ" {
        doc.root_style = merge_appearance_keeping_pos(doc.root_style, incoming);
        updated_count = 1;
    } else {
        let norm_kind = normalize_mindmap_kind(&kind_trim);
        fn apply_rec(
            nodes: &mut [OutlineNode],
            target_kind: &str,
            incoming: &Option<OutlineNodeStyle>,
            count: &mut usize,
        ) {
            for node in nodes.iter_mut() {
                if node.kind == target_kind {
                    node.style = merge_appearance_keeping_pos(node.style.clone(), incoming.clone());
                    *count += 1;
                }
                apply_rec(&mut node.children, target_kind, incoming, count);
            }
        }
        apply_rec(&mut doc.nodes, norm_kind, &incoming, &mut updated_count);
    }

    let saved = save_outline(root, doc, false)?;
    Ok(json!({
        "kind": kind_trim,
        "updated_count": updated_count,
        "outline": saved["outline"],
    }))
}

pub fn propose_draft_to_file(
    root: &Path,
    draft_path: &Path,
    title: &str,
    raw_nodes: &[Value],
) -> Result<Value, String> {
    if raw_nodes.is_empty() {
        return Err("nodes には1件以上の項目を指定してください。".into());
    }
    let mut converted: Vec<OutlineNode> = raw_nodes
        .iter()
        .map(|n| convert_ai_node(n, false))
        .collect();
    ensure_default_pages_on_top_nodes(root, &mut converted)?;
    let doc = sanitize_document(
        root,
        OutlineDocument {
            version: 1,
            title: title.to_string(),
            updated_at: utc_now(),
            root_style: None,
            nodes: converted,
        },
    )?;
    let payload = json!({
        "mode": "full",
        "outline": doc,
    });
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|e| e.to_string())?;
    fs::write(draft_path, bytes)
        .map_err(|e| format!("ドラフトファイルの書き出しに失敗しました: {e}"))?;
    let page_count = collect_resolved_pages(&doc).len();
    Ok(json!({
        "accepted": true,
        "title": doc.title,
        "page_count": page_count,
        "top_node_count": doc.nodes.len(),
    }))
}

pub fn propose_children_to_file(
    root: &Path,
    draft_path: &Path,
    target_id: &str,
    raw_children: &[Value],
    inside_page: bool,
) -> Result<Value, String> {
    if raw_children.is_empty() {
        return Err("children には1件以上の項目を指定してください。".into());
    }
    let mut seen = BTreeSet::new();
    let mut counter = 1usize;
    let mut children = Vec::with_capacity(raw_children.len());
    for item in raw_children {
        let converted = convert_ai_node(item, inside_page);
        children.push(sanitize_node(
            root,
            converted,
            &mut seen,
            &mut counter,
            inside_page,
        )?);
    }
    let payload = json!({
        "mode": "expand",
        "target_id": target_id,
        "children": children,
    });
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|e| e.to_string())?;
    fs::write(draft_path, bytes)
        .map_err(|e| format!("展開ドラフトの書き出しに失敗しました: {e}"))?;
    Ok(json!({
        "accepted": true,
        "target_id": target_id,
        "child_count": children.len(),
    }))
}

fn ai_outline_item_schema(depth: usize) -> Value {
    if depth == 0 {
        json!({
            "type": "object",
            "properties": {
                "title": { "type": "string" },
                "note": { "type": "string" },
                "kind": { "type": "string", "enum": ["heading", "point"] }
            },
            "required": ["title"],
            "additionalProperties": false
        })
    } else {
        json!({
            "type": "object",
            "properties": {
                "title": { "type": "string" },
                "note": { "type": "string" },
                "kind": { "type": "string", "enum": ["section", "page", "heading", "point"] },
                "page": { "type": "string" },
                "children": {
                    "type": "array",
                    "items": ai_outline_item_schema(depth - 1)
                }
            },
            "required": ["title"],
            "additionalProperties": false
        })
    }
}

fn convert_ai_node(raw: &Value, inside_page: bool) -> OutlineNode {
    let title = raw["title"].as_str().unwrap_or("項目").trim().to_string();
    let note = raw["note"].as_str().unwrap_or("").trim().to_string();
    let raw_kind = raw["kind"].as_str().unwrap_or("heading");
    let raw_page = raw["page"].as_str().unwrap_or("").trim();
    let page = if !inside_page && !raw_page.is_empty() {
        Some(raw_page.to_string())
    } else {
        None
    };
    let kind = if inside_page {
        if raw_kind == "point" {
            "point".to_string()
        } else {
            "heading".to_string()
        }
    } else if page.is_some() || raw_kind == "page" {
        "page".to_string()
    } else if raw_kind == "section" {
        "section".to_string()
    } else {
        "heading".to_string()
    };
    let next_inside = inside_page || kind == "page";
    let children = raw["children"]
        .as_array()
        .map(|arr| arr.iter().map(|c| convert_ai_node(c, next_inside)).collect())
        .unwrap_or_default();
    OutlineNode {
        id: String::new(),
        title,
        note,
        kind,
        page,
        collapsed: false,
        status: String::new(),
        assets: Vec::new(),
        tags: Vec::new(),
        style: None,
        children,
    }
}

pub fn suggest_outline(
    root: &Path,
    mode: &str,
    prompt_instruction: Option<&str>,
    current_outline: Option<OutlineDocument>,
    target_id: Option<&str>,
) -> Result<Value, String> {
    let config = read_config(root);
    ensure_ai_configured(&config)?;
    crate::agent::clear_progress(root);
    if config.connection_type == "cli" && matches!(config.agent.as_str(), "codex" | "claude") {
        return suggest_outline_via_mcp(
            root,
            mode,
            prompt_instruction,
            current_outline,
            target_id,
            &config.agent,
            &config.model,
        );
    }
    suggest_outline_with(
        root,
        mode,
        prompt_instruction,
        current_outline,
        target_id,
        &mut |prompt, schema| {
            crate::agent::traced_candidate(root, prompt, schema, &config.agent, &config.model)
        },
    )
}

fn suggest_outline_via_mcp(
    root: &Path,
    mode: &str,
    prompt_instruction: Option<&str>,
    current_outline: Option<OutlineDocument>,
    target_id: Option<&str>,
    agent: &str,
    model: &str,
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let draft_path = tmp.path().join("outline-draft.json");
    let user_instruction = prompt_instruction.unwrap_or("").trim();

    let prompt = match mode {
        "full" => {
            crate::agent::log_progress(
                root,
                "MCPツール経由でプロジェクト情報を確認し、アウトライン構成案を作成しています…",
            );
            format!(
                "You are an expert Japanese technical writer designing a structured manual outline for Munin Manual Studio.\n\
                 Use the connected `munin-studio` MCP server tools to complete this task:\n\
                 1. Call `outline-context` (with query `{user_instruction}`) to inspect the project's brief, application context, glossary, and existing pages.\n\
                 2. Design a logical, task-oriented Japanese manual outline (3 to 7 pages, starting with `index.md`, using `kind: \"page\"` or `kind: \"section\"` at the top level and `heading`/`point` children inside each page, with concise writing notes in `note`).\n\
                 3. Call `outline-propose-draft` with `title` and `nodes` to submit the draft.\n\
                 Rules:\n\
                 - You MUST call `outline-propose-draft` before finishing.\n\
                 - Do NOT invent nonexistent UI names or features; ground the outline in `outline-context` and the user request.\n\
                 - Do NOT edit any files directly.\n\
                 User request: {}",
                if user_instruction.is_empty() {
                    "（特になし。プロジェクト内容に最適な標準マニュアル構成を提案してください）"
                } else {
                    user_instruction
                }
            )
        }
        "expand" => {
            let doc = current_outline.ok_or("展開元のアウトラインデータが必要です。")?;
            let tid = target_id.ok_or("展開する対象の項目を選んでください。")?;
            let target = find_node_by_id(&doc.nodes, tid)
                .ok_or("指定されたアウトライン項目が見つかりません。")?;
            let inside_page =
                target.kind == "page" || target.page.is_some() || target.kind == "heading";
            crate::agent::log_progress(
                root,
                &format!("MCPツール経由で「{}」の子項目・要点を展開しています…", target.title),
            );
            format!(
                "You are expanding a single node in a Japanese technical manual outline using the `munin-studio` MCP server.\n\
                 1. Call `outline-context` to check project context and glossary.\n\
                 2. Propose 3 to 6 concrete child items (`heading` or `point`) under the target node without repeating existing children.\n\
                 3. Call `outline-propose-children` with `target_id`: \"{tid}\", `inside_page`: {inside_page}, and `children`.\n\
                 Rules:\n\
                 - You MUST call `outline-propose-children` before finishing.\n\
                 - Do NOT edit any files directly.\n\
                 Target node JSON: {}\n\
                 Additional instruction: {}",
                json!({
                    "manual_title": doc.title,
                    "target_node": target,
                }),
                if user_instruction.is_empty() {
                    "（なし）"
                } else {
                    user_instruction
                }
            )
        }
        other => return Err(format!("未対応のアウトラインAIモードです: {other}")),
    };

    let _stdout = crate::agent::run_mcp_outline_agent(root, &prompt, agent, model, &draft_path)?;
    if !draft_path.is_file() {
        return Err(
            "AIエージェントがMCPツール（outline-propose-draft / outline-propose-children）を呼び出さずに終了しました。もう一度お試しください。"
                .into(),
        );
    }
    let raw = fs::read_to_string(&draft_path)
        .map_err(|e| format!("MCP経由で作成されたアウトライン案を読み込めません: {e}"))?;
    let mut draft: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("MCP経由のアウトライン案の形式が不正です: {e}"))?;
    if mode == "full" {
        if let Some(obj) = draft.as_object_mut() {
            obj.insert("page_states".into(), json!(collect_page_states(root)));
        }
    }
    Ok(draft)
}

fn suggest_outline_with(
    root: &Path,
    mode: &str,
    prompt_instruction: Option<&str>,
    current_outline: Option<OutlineDocument>,
    target_id: Option<&str>,
    call_ai: &mut dyn FnMut(&str, &Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);

    let brief = crate::config::read_brief(root).unwrap_or_default();
    let app_context = crate::context::build_application_context(root);
    let user_instruction = prompt_instruction.unwrap_or("").trim();
    let glossary_hint = crate::glossary::prompt_section(root, user_instruction);

    match mode {
        "full" => {
            crate::agent::log_progress(root, "プロジェクト情報をもとにアウトライン構成案を作成しています…");
            let prompt = format!(
                "You are an expert Japanese technical writer designing a structured manual outline for Munin Manual Studio.\n\
                 Create a logical, task-oriented Japanese manual outline (3 to 7 pages, starting with index.md).\n\
                 Rules:\n\
                 - Top-level nodes should be either `kind: \"page\"` (with `page` set to a clean relative `.md` filename like `index.md`, `getting-started.md`, `guide.md`, `troubleshooting.md`) or `kind: \"section\"` grouping multiple `page` children.\n\
                 - Inside each `page`, add 2 to 5 `heading` children (and optional deeper `heading` or `point` children) representing concrete sections and key points to cover.\n\
                 - Put concise, concrete writing notes in `note` (what facts, steps, cautions, or diagrams belong there). Set `page: \"\"` for non-page nodes.\n\
                 - Do NOT invent nonexistent UI names or features; ground the outline strictly in the provided context and user request.\n\
                 {glossary_hint}\n\
                 Input JSON: {}",
                json!({
                    "user_instruction": user_instruction,
                    "brief": brief,
                    "application_context": app_context.prompt_summary,
                    "current_site_name": config.mkdocs.site_name,
                })
            );
            let schema = json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "nodes": {
                        "type": "array",
                        "items": ai_outline_item_schema(3)
                    }
                },
                "required": ["title", "nodes"],
                "additionalProperties": false
            });
            let answer = call_ai(&prompt, &schema)?;
            let raw_nodes = answer["nodes"]
                .as_array()
                .ok_or("AIが有効なアウトライン項目を返しませんでした。")?;
            if raw_nodes.is_empty() {
                return Err("AIが空のアウトラインを返しました。指示を補足して再試行してください。".into());
            }
            let mut converted: Vec<OutlineNode> =
                raw_nodes.iter().map(|n| convert_ai_node(n, false)).collect();
            ensure_default_pages_on_top_nodes(root, &mut converted)?;
            let doc = sanitize_document(
                root,
                OutlineDocument {
                    version: 1,
                    title: answer["title"].as_str().unwrap_or("").to_string(),
                    updated_at: utc_now(),
                    root_style: None,
                    nodes: converted,
                },
            )?;
            Ok(json!({
                "mode": "full",
                "outline": doc,
                "page_states": collect_page_states(root),
            }))
        }
        "expand" => {
            let doc = current_outline.ok_or("展開元のアウトラインデータが必要です。")?;
            let tid = target_id.ok_or("展開する対象の項目を選んでください。")?;
            let target = find_node_by_id(&doc.nodes, tid)
                .ok_or("指定されたアウトライン項目が見つかりません。")?;
            crate::agent::log_progress(
                root,
                &format!("「{}」の子項目・要点をAIで展開しています…", target.title),
            );
            let prompt = format!(
                "You are expanding a single node in a Japanese technical manual outline.\n\
                 Propose 3 to 6 concrete child items (`heading` for subsections or `point` for key facts/steps/cautions) under the target node.\n\
                 Do not repeat existing children verbatim; complement them logically. Do not invent product features.\n\
                 {glossary_hint}\n\
                 Input JSON: {}",
                json!({
                    "manual_title": doc.title,
                    "target_node": target,
                    "user_instruction": user_instruction,
                    "brief": brief,
                    "application_context": app_context.prompt_summary,
                })
            );
            let schema = json!({
                "type": "object",
                "properties": {
                    "children": {
                        "type": "array",
                        "items": ai_outline_item_schema(1)
                    }
                },
                "required": ["children"],
                "additionalProperties": false
            });
            let answer = call_ai(&prompt, &schema)?;
            let raw_children = answer["children"]
                .as_array()
                .ok_or("AIが展開項目を返しませんでした。")?;
            let inside_page = target.kind == "page" || target.page.is_some() || target.kind == "heading";
            let mut seen = BTreeSet::new();
            collect_existing_ids(&doc.nodes, &mut seen);
            let mut counter = seen.len() + 1;
            let mut children = Vec::with_capacity(raw_children.len());
            for item in raw_children {
                let converted = convert_ai_node(item, inside_page);
                children.push(sanitize_node(
                    root,
                    converted,
                    &mut seen,
                    &mut counter,
                    inside_page,
                )?);
            }
            Ok(json!({
                "mode": "expand",
                "target_id": tid,
                "children": children,
            }))
        }
        other => Err(format!("未対応のアウトラインAIモードです: {other}")),
    }
}

fn collect_existing_ids(nodes: &[OutlineNode], out: &mut BTreeSet<String>) {
    for n in nodes {
        if !n.id.is_empty() {
            out.insert(n.id.clone());
        }
        collect_existing_ids(&n.children, out);
    }
}

fn slugify_page_filename(title: &str, index: usize, used: &mut BTreeSet<String>) -> String {
    if index == 0 && !used.contains("index.md") {
        used.insert("index.md".to_string());
        return "index.md".to_string();
    }
    let ascii: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else if c == '-' || c == '_' || c == ' ' {
                '-'
            } else {
                '\0'
            }
        })
        .filter(|&c| c != '\0')
        .collect();
    let trimmed = ascii
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let base = if trimmed.len() >= 3 {
        trimmed
    } else {
        format!("page-{:02}", index + 1)
    };
    let mut candidate = format!("{base}.md");
    let mut suffix = 2usize;
    while used.contains(&candidate) {
        candidate = format!("{base}-{suffix}.md");
        suffix += 1;
    }
    used.insert(candidate.clone());
    candidate
}

fn ensure_default_pages_on_top_nodes(
    root: &Path,
    nodes: &mut [OutlineNode],
) -> Result<(), String> {
    let mut used = BTreeSet::new();
    let mut page_index = 0usize;
    for node in nodes.iter_mut() {
        if node.kind == "section" {
            for child in node.children.iter_mut() {
                if child.kind == "page" {
                    let assigned = match child.page.as_deref() {
                        Some(raw) if !raw.trim().is_empty() => {
                            let clean = normalize_outline_page_path(root, raw)
                                .unwrap_or_else(|_| slugify_page_filename(&child.title, page_index, &mut used));
                            used.insert(clean.clone());
                            clean
                        }
                        _ => slugify_page_filename(&child.title, page_index, &mut used),
                    };
                    child.page = Some(assigned);
                    page_index += 1;
                }
            }
        } else if node.kind == "page" || node.page.is_some() {
            let assigned = match node.page.as_deref() {
                Some(raw) if !raw.trim().is_empty() => {
                    let clean = normalize_outline_page_path(root, raw)
                        .unwrap_or_else(|_| slugify_page_filename(&node.title, page_index, &mut used));
                    used.insert(clean.clone());
                    clean
                }
                _ => slugify_page_filename(&node.title, page_index, &mut used),
            };
            node.kind = "page".to_string();
            node.page = Some(assigned);
            page_index += 1;
        }
    }
    Ok(())
}

fn collect_resolved_pages(doc: &OutlineDocument) -> Vec<ResolvedPageTarget> {
    let mut out = Vec::new();
    let mut used = BTreeSet::new();
    let mut idx = 0usize;

    fn walk(
        nodes: &[OutlineNode],
        section: &str,
        used: &mut BTreeSet<String>,
        idx: &mut usize,
        out: &mut Vec<ResolvedPageTarget>,
    ) {
        for node in nodes {
            if node.kind == "page" || node.page.is_some() {
                let page_rel = node
                    .page
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| slugify_page_filename(&node.title, *idx, used));
                used.insert(page_rel.clone());
                *idx += 1;
                out.push(ResolvedPageTarget {
                    node_id: node.id.clone(),
                    section_name: section.to_string(),
                    page_rel,
                    title: node.title.clone(),
                    note: node.note.clone(),
                    assets: node.assets.clone(),
                    children: node.children.clone(),
                });
            } else {
                let next_sec = if node.kind == "section" {
                    node.title.as_str()
                } else {
                    section
                };
                walk(&node.children, next_sec, used, idx, out);
            }
        }
    }

    walk(&doc.nodes, "", &mut used, &mut idx, &mut out);

    // Fallback: if user wrote only headings/points without marking any page node yet,
    // treat the entire outline document as `index.md` so generation works immediately.
    if out.is_empty() && !doc.nodes.is_empty() {
        out.push(ResolvedPageTarget {
            node_id: doc.nodes[0].id.clone(),
            section_name: String::new(),
            page_rel: "index.md".to_string(),
            title: if doc.title.trim().is_empty() {
                "マニュアル".to_string()
            } else {
                doc.title.clone()
            },
            note: String::new(),
            assets: Vec::new(),
            children: doc.nodes.clone(),
        });
    }
    out
}

fn relative_page_link(from_page: &str, to_page: &str) -> String {
    let from_dir = Path::new(from_page)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let from_parts: Vec<&str> = from_dir.split('/').filter(|s| !s.is_empty()).collect();
    let to_parts: Vec<&str> = to_page.split('/').filter(|s| !s.is_empty()).collect();
    let common = from_parts
        .iter()
        .zip(&to_parts)
        .take_while(|(a, b)| a == b)
        .count();
    let mut rel_parts: Vec<String> = vec!["..".to_string(); from_parts.len() - common];
    for comp in &to_parts[common..] {
        rel_parts.push((*comp).to_string());
    }
    if rel_parts.is_empty() {
        Path::new(to_page)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(to_page)
            .replace(' ', "%20")
    } else {
        rel_parts.join("/").replace(' ', "%20")
    }
}

pub fn review_outline(
    root: &Path,
    current_outline: Option<OutlineDocument>,
) -> Result<Value, String> {
    let config = read_config(root);
    ensure_ai_configured(&config)?;
    crate::agent::clear_progress(root);
    review_outline_with(root, current_outline, &mut |prompt, schema| {
        crate::agent::traced_candidate(root, prompt, schema, &config.agent, &config.model)
    })
}

fn review_outline_with(
    root: &Path,
    current_outline: Option<OutlineDocument>,
    call_ai: &mut dyn FnMut(&str, &Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let doc = match current_outline {
        Some(raw) => sanitize_document(root, raw)?,
        None => {
            let loaded = read_outline(root)?;
            serde_json::from_value::<OutlineDocument>(loaded["outline"].clone())
                .map_err(|e| format!("アウトラインを読み込めません: {e}"))?
        }
    };
    if doc.nodes.is_empty() {
        return Err("レビュー対象のアウトライン項目がありません。先に項目を追加してください。".into());
    }
    let brief = crate::config::read_brief(root).unwrap_or_default();
    let app_context = crate::context::build_application_context(root);
    crate::agent::log_progress(root, "アウトライン全体の構成・抜け漏れ・重複をAIで診断しています…");

    let prompt = format!(
        "You are an expert Japanese technical documentation architect reviewing a manual outline.\n\
         Analyze the entire outline for reader flow, missing prerequisites or topics, duplicate/overlapping headings, and structural improvements.\n\
         Respond in clear, actionable Japanese. Do NOT invent product features outside the provided context.\n\
         Input JSON: {}",
        json!({
            "outline": doc,
            "brief": brief,
            "application_context": app_context.prompt_summary,
        })
    );
    let schema = json!({
        "type": "object",
        "properties": {
            "summary": { "type": "string" },
            "strengths": { "type": "array", "items": { "type": "string" } },
            "gaps": { "type": "array", "items": { "type": "string" } },
            "duplicates": { "type": "array", "items": { "type": "string" } },
            "flow_suggestions": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["summary", "strengths", "gaps", "duplicates", "flow_suggestions"],
        "additionalProperties": false
    });
    let answer = call_ai(&prompt, &schema)?;
    Ok(json!({
        "summary": answer["summary"].as_str().unwrap_or("").trim(),
        "strengths": answer["strengths"].as_array().cloned().unwrap_or_default(),
        "gaps": answer["gaps"].as_array().cloned().unwrap_or_default(),
        "duplicates": answer["duplicates"].as_array().cloned().unwrap_or_default(),
        "flow_suggestions": answer["flow_suggestions"].as_array().cloned().unwrap_or_default(),
    }))
}

fn is_image_asset_path(entry: &str) -> bool {
    let lower = entry.trim().to_ascii_lowercase();
    lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".svg")
}

fn collect_node_assets(node: &OutlineNode, from_page: &str, out: &mut Vec<Value>) {
    for asset in &node.assets {
        let trimmed = asset.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_image_asset_path(trimmed) {
            out.push(json!({
                "node_title": node.title,
                "kind": "existing_image",
                "href": relative_page_link(from_page, trimmed),
                "raw": trimmed,
            }));
        } else {
            out.push(json!({
                "node_title": node.title,
                "kind": "planned_screenshot",
                "description": trimmed,
            }));
        }
    }
    for child in &node.children {
        collect_node_assets(child, from_page, out);
    }
}

fn collect_target_assets(target: &ResolvedPageTarget) -> Vec<Value> {
    let mut out = Vec::new();
    for asset in &target.assets {
        let trimmed = asset.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_image_asset_path(trimmed) {
            out.push(json!({
                "node_title": target.title,
                "kind": "existing_image",
                "href": relative_page_link(&target.page_rel, trimmed),
                "raw": trimmed,
            }));
        } else {
            out.push(json!({
                "node_title": target.title,
                "kind": "planned_screenshot",
                "description": trimmed,
            }));
        }
    }
    for child in &target.children {
        collect_node_assets(child, &target.page_rel, &mut out);
    }
    out
}

fn render_deterministic_children(nodes: &[OutlineNode], heading_level: usize, out: &mut String) {
    for node in nodes {
        if node.kind == "point" {
            out.push_str(&format!("- **{}**", node.title));
            if !node.note.is_empty() {
                out.push_str(&format!(" — {}", node.note.replace('\n', " / ")));
            }
            out.push('\n');
            if !node.children.is_empty() {
                for sub in &node.children {
                    out.push_str(&format!("  - {}", sub.title));
                    if !sub.note.is_empty() {
                        out.push_str(&format!("（{}）", sub.note.replace('\n', " ")));
                    }
                    out.push('\n');
                }
            }
        } else {
            if !out.ends_with("\n\n") && !out.is_empty() {
                out.push('\n');
            }
            let hashes = "#".repeat(heading_level.clamp(2, 6));
            out.push_str(&format!("{hashes} {}\n\n", node.title));
            if !node.note.is_empty() {
                for line in node.note.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    out.push_str(&format!("{line}\n\n"));
                }
            }
            for asset in &node.assets {
                let trimmed = asset.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if is_image_asset_path(trimmed) {
                    out.push_str(&format!("![{}]({})\n\n", node.title, trimmed));
                } else {
                    out.push_str(&format!("<!-- ai-note: ここに「{}」のスクリーンショットを挿入 -->\n\n", trimmed));
                }
            }
            if !node.children.is_empty() {
                render_deterministic_children(&node.children, (heading_level + 1).min(6), out);
                if !out.ends_with("\n\n") {
                    out.push('\n');
                }
            }
        }
    }
}

fn render_deterministic_page(
    target: &ResolvedPageTarget,
    all_pages: &[ResolvedPageTarget],
) -> String {
    let mut md = format!("# {}\n\n", target.title);
    if !target.note.is_empty() {
        md.push_str(&format!("{}\n\n", target.note));
    }
    render_deterministic_children(&target.children, 2, &mut md);

    if (target.page_rel == "index.md" || target.page_rel == "README.md") && all_pages.len() > 1 {
        md.push_str("## ページ一覧\n\n");
        for p in all_pages {
            if p.page_rel == target.page_rel {
                continue;
            }
            let href = relative_page_link(&target.page_rel, &p.page_rel);
            if p.note.is_empty() {
                md.push_str(&format!("- [{}]({href})\n", p.title));
            } else {
                let first_line = p.note.lines().next().unwrap_or("");
                md.push_str(&format!("- [{}]({href}) — {first_line}\n", p.title));
            }
        }
        md.push('\n');
    }
    format!("{}\n", md.trim_end())
}

fn find_section_in_page<'a>(
    children: &'a [OutlineNode],
    target_id: &str,
    level: usize,
) -> Option<(&'a OutlineNode, usize)> {
    for node in children {
        if node.id == target_id {
            return Some((node, level.clamp(2, 6)));
        }
        let next_level = if node.kind == "point" {
            level
        } else {
            (level + 1).min(6)
        };
        if let Some(found) = find_section_in_page(&node.children, target_id, next_level) {
            return Some(found);
        }
    }
    None
}

fn merge_generated_section_into_page(
    existing_page: &str,
    page_title: &str,
    section_title: &str,
    heading_level: usize,
    section_markdown: &str,
) -> String {
    let trimmed_section = section_markdown.trim();
    if existing_page.trim().is_empty() {
        return format!("# {page_title}\n\n{trimmed_section}\n");
    }

    let fences = get_code_block_ranges(existing_page);
    let mut offset = 0usize;
    let mut match_range: Option<(usize, usize)> = None;
    let mut found_start: Option<(usize, usize)> = None;

    for line in existing_page.split_inclusive('\n') {
        let inside_fence = is_inside_ranges(&(offset..offset + line.len()), &fences);
        if !inside_fence {
            let t = line.trim_end_matches(&['\r', '\n'][..]).trim();
            let hashes = t.chars().take_while(|&c| c == '#').count();
            if (1..=6).contains(&hashes) && t.chars().nth(hashes) == Some(' ') {
                let label = t[hashes..].trim().trim_end_matches('#').trim();
                if let Some((start_offset, start_level)) = found_start {
                    if hashes <= start_level {
                        match_range = Some((start_offset, offset));
                        found_start = None;
                        break;
                    }
                } else if label == section_title {
                    found_start = Some((offset, hashes.max(2)));
                }
            }
        }
        offset += line.len();
    }
    if let Some((start_offset, _)) = found_start {
        match_range = Some((start_offset, existing_page.len()));
    }

    let normalized_section = if trimmed_section.starts_with('#') {
        trimmed_section.to_string()
    } else {
        format!("{} {}\n\n{}", "#".repeat(heading_level.clamp(2, 6)), section_title, trimmed_section)
    };

    if let Some((start, end)) = match_range {
        let before = existing_page[..start].trim_end();
        let after = existing_page[end..].trim_start_matches(&['\r', '\n'][..]);
        let mut combined = String::new();
        if !before.is_empty() {
            combined.push_str(before);
            combined.push_str("\n\n");
        }
        combined.push_str(&normalized_section);
        if !after.is_empty() {
            combined.push_str("\n\n");
            combined.push_str(after.trim_end());
        }
        format!("{}\n", combined.trim_end())
    } else {
        format!("{}\n\n{}\n", existing_page.trim_end(), normalized_section)
    }
}

fn read_existing_page_content(
    root: &Path,
    page_rel: &str,
    editor_override: Option<(&str, &str)>,
) -> (bool, String, Option<String>) {
    let saved = crate::editor::read(root, page_rel).ok();
    if let Some((open_page, open_content)) = editor_override {
        if let Ok(norm_open) = normalize_outline_page_path(root, open_page) {
            if norm_open == page_rel {
                let revision = saved
                    .filter(|doc| doc.content == open_content)
                    .map(|doc| doc.revision);
                return (true, open_content.to_string(), revision);
            }
        }
    }
    match saved {
        Some(doc) => (true, doc.content, Some(doc.revision)),
        None => (false, String::new(), None),
    }
}

pub fn generate_manuscript(
    root: &Path,
    outline_override: Option<OutlineDocument>,
    scope: &str,
    target_id: Option<&str>,
    instruction: Option<&str>,
    use_ai: bool,
    editor_override: Option<(&str, &str)>,
) -> Result<Value, String> {
    let config = read_config(root);
    if use_ai {
        ensure_ai_configured(&config)?;
    }
    generate_manuscript_with(
        root,
        outline_override,
        scope,
        target_id,
        instruction,
        use_ai,
        editor_override,
        &mut |prompt, schema| {
            crate::agent::traced_candidate(root, prompt, schema, &config.agent, &config.model)
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn generate_manuscript_with(
    root: &Path,
    outline_override: Option<OutlineDocument>,
    scope: &str,
    target_id: Option<&str>,
    instruction: Option<&str>,
    use_ai: bool,
    editor_override: Option<(&str, &str)>,
    call_ai: &mut dyn FnMut(&str, &Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }

    let doc = match outline_override {
        Some(raw) => sanitize_document(root, raw)?,
        None => {
            let loaded = read_outline(root)?;
            serde_json::from_value::<OutlineDocument>(loaded["outline"].clone())
                .map_err(|e| format!("アウトラインを読み込めません: {e}"))?
        }
    };

    if doc.nodes.is_empty() {
        return Err("アウトラインに項目がありません。先に項目を追加してください。".into());
    }

    let all_pages = collect_resolved_pages(&doc);
    if all_pages.is_empty() {
        return Err("生成対象となるページ項目がありません。".into());
    }

    let brief = crate::config::read_brief(root).unwrap_or_default();
    let app_context = if use_ai {
        Some(crate::context::build_application_context(root))
    } else {
        None
    };
    let extra_instruction = instruction.unwrap_or("").trim();

    if scope == "section" {
        let tid = target_id.ok_or("生成する節（見出し）の項目を指定してください。")?;
        let (owner_page, section_node, heading_level) = all_pages
            .iter()
            .find_map(|p| {
                find_section_in_page(&p.children, tid, 2).map(|(sec, lvl)| (p, sec, lvl))
            })
            .ok_or("選択した項目はページ内の見出しではありません。ページ単位または全体生成を選んでください。")?;

        let (exists, existing_content, existing_revision) =
            read_existing_page_content(root, &owner_page.page_rel, editor_override);

        let section_md = if use_ai {
            crate::agent::log_progress(
                root,
                &format!(
                    "{} の「{}」セクションをAIで執筆しています…",
                    owner_page.page_rel, section_node.title
                ),
            );
            let glossary_hint = crate::glossary::prompt_section(
                root,
                &format!("{} {} {}", owner_page.title, section_node.title, section_node.note),
            );
            let sibling_links: Vec<Value> = all_pages
                .iter()
                .filter(|p| p.page_rel != owner_page.page_rel)
                .map(|p| {
                    json!({
                        "title": p.title,
                        "href": relative_page_link(&owner_page.page_rel, &p.page_rel),
                    })
                })
                .collect();
            let mut section_assets = Vec::new();
            collect_node_assets(section_node, &owner_page.page_rel, &mut section_assets);
            let prompt = format!(
                "{}\n\nWrite ONLY the Japanese Markdown section starting with `{} {}` for page `{}` (`# {}`).\n\
                 Rules:\n\
                 - Cover every child heading and bullet point in `section_outline` faithfully.\n\
                 - Do NOT include the page's top `# H1` title; start with `{} {}`.\n\
                 - If `planned_assets` contains `existing_image` items, embed them using Markdown image syntax with their exact `href`. For `planned_screenshot` items, insert `<!-- ai-note: ここに「...」のスクリーンショットを挿入 -->`.\n\
                 - Never invent fake image paths; if another screenshot is needed, leave `<!-- ai-note: ここに「...」画面のスクリーンショットを挿入 -->`.\n\
                 - Do not invent UI names or features outside the supplied context.\n\
                 {glossary_hint}\n\
                 Input JSON: {}",
                crate::rich_template::guide(),
                "#".repeat(heading_level),
                section_node.title,
                owner_page.page_rel,
                owner_page.title,
                "#".repeat(heading_level),
                section_node.title,
                json!({
                    "manual_title": doc.title,
                    "page_title": owner_page.title,
                    "page_note": owner_page.note,
                    "section_heading_level": heading_level,
                    "section_outline": section_node,
                    "planned_assets": section_assets,
                    "other_pages_for_links": sibling_links,
                    "user_instruction": extra_instruction,
                    "brief": brief,
                    "application_context": app_context.as_ref().map(|c| &c.prompt_summary),
                })
            );
            let schema = json!({
                "type": "object",
                "properties": { "content": { "type": "string" } },
                "required": ["content"],
                "additionalProperties": false
            });
            let answer = call_ai(&prompt, &schema)?;
            let raw_md = answer["content"]
                .as_str()
                .ok_or("AIがセクション本文を返しませんでした。")?;
            crate::legacy_ai::plain_markdown(raw_md, None)
        } else {
            let mut buf = String::new();
            render_deterministic_children(std::slice::from_ref(section_node), heading_level, &mut buf);
            buf
        };

        let merged = merge_generated_section_into_page(
            &existing_content,
            &owner_page.title,
            &section_node.title,
            heading_level,
            &section_md,
        );

        return Ok(json!({
            "scope": "section",
            "use_ai": use_ai,
            "items": [{
                "node_id": section_node.id,
                "page": owner_page.page_rel,
                "title": format!("{} — {}", owner_page.title, section_node.title),
                "exists": exists,
                "existing_content": existing_content,
                "existing_revision": existing_revision,
                "section_markdown": section_md.trim(),
                "generated_content": merged,
            }]
        }));
    }

    let targets: Vec<&ResolvedPageTarget> = match scope {
        "all" => {
            if all_pages.len() > MAX_GENERATED_PAGES {
                return Err(format!(
                    "一度に一括生成できるページ数は最大{MAX_GENERATED_PAGES}ページです（現在{}ページ）。ページ単位で生成してください。",
                    all_pages.len()
                ));
            }
            all_pages.iter().collect()
        }
        "page" => {
            let tid = target_id.ok_or("生成するページ項目を選んでください。")?;
            let found = all_pages
                .iter()
                .find(|p| p.node_id == tid)
                .ok_or("指定されたページ項目が見つかりません。")?;
            vec![found]
        }
        other => return Err(format!("未対応の生成範囲です: {other}")),
    };

    let total = targets.len();
    let mut items = Vec::with_capacity(total);

    for (idx, target) in targets.into_iter().enumerate() {
        let (exists, existing_content, existing_revision) =
            read_existing_page_content(root, &target.page_rel, editor_override);

        let generated_content = if use_ai {
            crate::agent::log_progress(
                root,
                &format!(
                    "({}/{total}) {}（「{}」）の原稿をAIで生成しています…",
                    idx + 1,
                    target.page_rel,
                    target.title
                ),
            );
            let glossary_hint = crate::glossary::prompt_section(
                root,
                &format!("{} {}", target.title, target.note),
            );
            let cross_links: Vec<Value> = all_pages
                .iter()
                .filter(|p| p.page_rel != target.page_rel)
                .map(|p| {
                    json!({
                        "title": p.title,
                        "section": p.section_name,
                        "href": relative_page_link(&target.page_rel, &p.page_rel),
                    })
                })
                .collect();
            let target_assets = collect_target_assets(target);
            let prompt = format!(
                "{}\n\nWrite a complete, well-structured Japanese Markdown manual page for `{}`.\n\
                 Rules:\n\
                 - Start with `# {}`.\n\
                 - Follow the heading hierarchy (`##`, `###`, `####`) and cover every note and bullet point defined in `page_outline`.\n\
                 - Write clear, actionable prose, numbered procedures, expected outcomes, and helpful GitHub Alerts (`> [!TIP]`, `> [!NOTE]`, `> [!IMPORTANT]`) or Mermaid diagrams where appropriate.\n\
                 - When linking to other pages in this manual, ONLY use the exact `href` values in `other_pages_for_links`.\n\
                 - If `planned_assets` contains `existing_image` items, embed them using Markdown image syntax with their exact `href`. For `planned_screenshot` items, insert `<!-- ai-note: ここに「...」のスクリーンショットを挿入 -->`.\n\
                 - Never invent nonexistent image file paths; where a screenshot would help, insert `<!-- ai-note: ここに「...」画面のスクリーンショットを挿入 -->`.\n\
                 - Do NOT invent product features or UI labels outside the supplied outline, brief, and application context.\n\
                 {glossary_hint}\n\
                 Input JSON: {}",
                crate::rich_template::guide(),
                target.page_rel,
                target.title,
                json!({
                    "manual_title": doc.title,
                    "section": target.section_name,
                    "page_path": target.page_rel,
                    "page_outline": {
                        "title": target.title,
                        "note": target.note,
                        "children": target.children,
                    },
                    "planned_assets": target_assets,
                    "other_pages_for_links": cross_links,
                    "user_instruction": extra_instruction,
                    "brief": brief,
                    "application_context": app_context.as_ref().map(|c| &c.prompt_summary),
                })
            );
            let schema = json!({
                "type": "object",
                "properties": { "content": { "type": "string" } },
                "required": ["content"],
                "additionalProperties": false
            });
            let answer = call_ai(&prompt, &schema)?;
            let raw_md = answer["content"]
                .as_str()
                .ok_or_else(|| format!("AIが {} の本文を返しませんでした。", target.page_rel))?;
            let clean = crate::legacy_ai::plain_markdown(raw_md, None);
            format!("{}\n", clean.trim_end())
        } else {
            render_deterministic_page(target, &all_pages)
        };

        items.push(json!({
            "node_id": target.node_id,
            "page": target.page_rel,
            "title": target.title,
            "section": target.section_name,
            "exists": exists,
            "existing_content": existing_content,
            "existing_revision": existing_revision,
            "generated_content": generated_content,
        }));
    }

    Ok(json!({
        "scope": scope,
        "use_ai": use_ai,
        "items": items,
    }))
}

#[derive(Debug, Deserialize)]
pub struct ApplyGeneratedPageItem {
    pub page: String,
    pub content: String,
    pub revision: Option<String>,
}

pub fn apply_generated_pages(
    root: &Path,
    pages: &[ApplyGeneratedPageItem],
    outline_to_save: Option<OutlineDocument>,
    sync_nav: bool,
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    if pages.is_empty() {
        return Err("保存するページを1件以上選択してください。".into());
    }

    let mut saved_pages = Vec::with_capacity(pages.len());
    for item in pages {
        let clean_page = normalize_outline_page_path(root, &item.page)?;
        let _lock = crate::workflow::page_lock(root, &clean_page)?;
        let saved = crate::editor::save(root, &clean_page, &item.content, item.revision.as_deref())?;
        saved_pages.push(saved.page);
    }

    let mut synced_nav_count = 0usize;
    if let Some(doc) = outline_to_save {
        let save_res = save_outline(root, doc, sync_nav)?;
        synced_nav_count = save_res["synced_nav_count"].as_u64().unwrap_or(0) as usize;
    } else if sync_nav {
        let loaded = read_outline(root)?;
        if loaded["exists"].as_bool() == Some(true) {
            if let Ok(doc) = serde_json::from_value::<OutlineDocument>(loaded["outline"].clone()) {
                let nav_entries = nav_entries_from_outline(root, &doc);
                if !nav_entries.is_empty() {
                    let _nav_lock = crate::workflow::resource_lock(root, "manual_setting.json")?;
                    let saved = crate::config::save_publication_nav(root, &nav_entries, None)?;
                    synced_nav_count = saved.len();
                }
            }
        }
    }

    Ok(json!({
        "saved_pages": saved_pages,
        "synced_nav_count": synced_nav_count,
        "page_states": collect_page_states(root),
    }))
}

fn extract_h1_title(content: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(h1) = trimmed.strip_prefix("# ") {
            let t = h1.trim().trim_end_matches('#').trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn collect_outline_page_nodes<'a>(nodes: &'a [OutlineNode], out: &mut Vec<(&'a OutlineNode, String)>, docs_prefix: &str) {
    for node in nodes {
        if let Some(raw_page) = node.page.as_deref() {
            let norm = normalize_rel_path(raw_page);
            let rel = if !docs_prefix.is_empty() && norm.starts_with(docs_prefix) {
                norm[docs_prefix.len()..].to_string()
            } else {
                norm
            };
            if !rel.is_empty() {
                out.push((node, rel));
            }
        }
        collect_outline_page_nodes(&node.children, out, docs_prefix);
    }
}

fn update_outline_titles_from_files(nodes: &mut [OutlineNode], file_titles: &BTreeMap<String, String>, docs_prefix: &str) -> usize {
    let mut updated = 0usize;
    for node in nodes.iter_mut() {
        if let Some(raw_page) = node.page.as_deref() {
            let norm = normalize_rel_path(raw_page);
            let rel = if !docs_prefix.is_empty() && norm.starts_with(docs_prefix) {
                norm[docs_prefix.len()..].to_string()
            } else {
                norm
            };
            if let Some(file_title) = file_titles.get(&rel) {
                if !file_title.is_empty() && node.title.trim() != file_title.as_str() {
                    node.title = file_title.clone();
                    updated += 1;
                }
            }
        }
        updated += update_outline_titles_from_files(&mut node.children, file_titles, docs_prefix);
    }
    updated
}

pub fn sync_status(root: &Path) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);
    let docs_norm = normalize_rel_path(&config.docs);
    let docs_prefix = if docs_norm.is_empty() || docs_norm == "." {
        String::new()
    } else {
        format!("{docs_norm}/")
    };

    let loaded = read_outline(root)?;
    let has_outline = loaded["exists"].as_bool() == Some(true);
    let doc: OutlineDocument = serde_json::from_value(loaded["outline"].clone())
        .map_err(|e| format!("アウトラインを読み込めません: {e}"))?;

    let mut file_map: BTreeMap<String, String> = BTreeMap::new();
    for (page, path) in collect_target_markdown_files(root, &config) {
        let norm = normalize_rel_path(&page);
        let rel = if !docs_prefix.is_empty() && norm.starts_with(&docs_prefix) {
            norm[docs_prefix.len()..].to_string()
        } else {
            norm
        };
        let content = fs::read_to_string(&path).unwrap_or_default();
        let h1 = extract_h1_title(&content).unwrap_or_else(|| {
            Path::new(&rel)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&rel)
                .to_string()
        });
        file_map.insert(rel, h1);
    }

    let mut outline_nodes = Vec::new();
    collect_outline_page_nodes(&doc.nodes, &mut outline_nodes, &docs_prefix);

    let mut tracked_pages = BTreeSet::new();
    let mut missing_files = Vec::new();
    let mut title_mismatches = Vec::new();

    for (node, rel) in &outline_nodes {
        tracked_pages.insert(rel.clone());
        if let Some(file_title) = file_map.get(rel) {
            if !file_title.is_empty() && node.title.trim() != file_title.as_str() {
                title_mismatches.push(json!({
                    "node_id": node.id,
                    "page": rel,
                    "outline_title": node.title,
                    "file_title": file_title,
                }));
            }
        } else {
            missing_files.push(json!({
                "node_id": node.id,
                "title": node.title,
                "page": rel,
                "note": node.note,
            }));
        }
    }

    let mut untracked_pages = Vec::new();
    for (rel, title) in &file_map {
        if !tracked_pages.contains(rel) {
            untracked_pages.push(json!({
                "page": rel,
                "title": title,
            }));
        }
    }

    let outline_nav = nav_entries_from_outline(root, &doc);
    let outline_nav_pages: Vec<String> = outline_nav.iter().map(|n| normalize_rel_path(&n.page)).collect();
    let current_nav_pages: Vec<String> = config
        .mkdocs
        .nav
        .iter()
        .filter(|n| !n.hidden)
        .map(|n| normalize_rel_path(&n.page))
        .collect();
    let nav_drift = !outline_nav_pages.is_empty() && outline_nav_pages != current_nav_pages;

    let in_sync = missing_files.is_empty()
        && untracked_pages.is_empty()
        && title_mismatches.is_empty()
        && !nav_drift;

    Ok(json!({
        "has_outline": has_outline,
        "in_sync": in_sync,
        "missing_files": missing_files,
        "untracked_pages": untracked_pages,
        "title_mismatches": title_mismatches,
        "nav_drift": nav_drift,
        "outline_nav_count": outline_nav_pages.len(),
        "current_nav_count": current_nav_pages.len(),
    }))
}

pub fn sync_apply(root: &Path, mode: &str) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("プロジェクトのフォルダーが見つかりません。".into());
    }
    let config = read_config(root);
    let docs_norm = normalize_rel_path(&config.docs);
    let docs_prefix = if docs_norm.is_empty() || docs_norm == "." {
        String::new()
    } else {
        format!("{docs_norm}/")
    };
    let loaded = read_outline(root)?;
    let mut doc: OutlineDocument = serde_json::from_value(loaded["outline"].clone())
        .map_err(|e| format!("アウトラインを読み込めません: {e}"))?;

    match mode {
        "outline-to-nav" => {
            let nav_entries = nav_entries_from_outline(root, &doc);
            if nav_entries.is_empty() {
                return Err("ナビゲーションへ反映できるページノードがマインドマップにありません。".into());
            }
            let _nav_lock = crate::workflow::resource_lock(root, "manual_setting.json")?;
            let saved = crate::config::save_publication_nav(root, &nav_entries, None)?;
            Ok(json!({
                "mode": mode,
                "synced_nav_count": saved.len(),
                "status": sync_status(root)?,
            }))
        }
        "files-to-outline" => {
            let mut file_map: BTreeMap<String, String> = BTreeMap::new();
            for (page, path) in collect_target_markdown_files(root, &config) {
                let norm = normalize_rel_path(&page);
                let rel = if !docs_prefix.is_empty() && norm.starts_with(&docs_prefix) {
                    norm[docs_prefix.len()..].to_string()
                } else {
                    norm
                };
                let content = fs::read_to_string(&path).unwrap_or_default();
                let h1 = extract_h1_title(&content).unwrap_or_else(|| {
                    Path::new(&rel)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&rel)
                        .to_string()
                });
                file_map.insert(rel, h1);
            }
            let mut existing = Vec::new();
            collect_outline_page_nodes(&doc.nodes, &mut existing, &docs_prefix);
            let tracked: BTreeSet<String> = existing.into_iter().map(|(_, p)| p).collect();

            let updated_titles = update_outline_titles_from_files(&mut doc.nodes, &file_map, &docs_prefix);
            let mut added_count = 0usize;
            for (rel, title) in &file_map {
                if !tracked.contains(rel) {
                    doc.nodes.push(OutlineNode {
                        id: String::new(),
                        title: title.clone(),
                        note: String::new(),
                        kind: "page".to_string(),
                        page: Some(rel.clone()),
                        collapsed: false,
                        status: "done".to_string(),
                        assets: Vec::new(),
                        tags: Vec::new(),
                        style: None,
                        children: Vec::new(),
                    });
                    added_count += 1;
                }
            }
            let saved = save_outline(root, doc, false)?;
            Ok(json!({
                "mode": mode,
                "added_nodes": added_count,
                "updated_titles": updated_titles,
                "outline": saved["outline"],
                "status": sync_status(root)?,
            }))
        }
        "create-missing-files" => {
            let status = sync_status(root)?;
            let missing = status["missing_files"].as_array().cloned().unwrap_or_default();
            let mut created_pages = Vec::new();
            for item in missing {
                let Some(page) = item["page"].as_str() else { continue };
                let title = item["title"].as_str().unwrap_or("新しいページ");
                let note = item["note"].as_str().unwrap_or("");
                let clean_page = normalize_outline_page_path(root, page)?;
                let mut body = format!("# {title}\n\n");
                if !note.trim().is_empty() {
                    body.push_str(&format!("<!-- ai-note: {} -->\n\n", note.trim()));
                }
                let _lock = crate::workflow::page_lock(root, &clean_page)?;
                let saved = crate::editor::save(root, &clean_page, &body, None)?;
                created_pages.push(saved.page);
            }
            Ok(json!({
                "mode": mode,
                "created_pages": created_pages,
                "status": sync_status(root)?,
            }))
        }
        _ => Err(format!("未対応の同期モードです: {mode}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn outline_save_read_import_and_deterministic_generate_roundtrip() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("docs/ガイド 応用")).unwrap();
        fs::write(
            root.join("manual_setting.json"),
            r#"{"docs":"docs","output":"site","connection_type":"none","mkdocs":{"site_name":"テスト製品"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("docs/index.md"),
            "# はじめに\n\n概要の説明です。\n\n## 特徴\n\n- 高速動作\n\n### 詳細ポイント\n\n補足説明です。\n",
        )
        .unwrap();
        fs::write(
            root.join("docs/ガイド 応用/設定.md"),
            "# 設定ガイド\n\n## 初期設定\n\n手順を説明します。\n",
        )
        .unwrap();

        // Reject path traversal.
        assert!(normalize_outline_page_path(root, "../secret.md").is_err());
        assert!(normalize_outline_page_path(root, "C:\\secret.md").is_err());
        assert_eq!(
            normalize_outline_page_path(root, "docs\\ガイド 応用\\設定").unwrap(),
            "ガイド 応用/設定.md"
        );

        // Import from existing pages.
        let imported = import_existing_outline(root).unwrap();
        assert_eq!(imported["imported_pages"], 2);
        let doc: OutlineDocument = serde_json::from_value(imported["outline"].clone()).unwrap();
        assert_eq!(doc.nodes.len(), 2);
        assert_eq!(doc.nodes[0].page.as_deref(), Some("index.md"));
        assert_eq!(doc.nodes[0].children[0].title, "特徴");
        assert_eq!(doc.nodes[0].children[0].children[0].title, "詳細ポイント");

        // Save with nav sync and read back.
        let saved = save_outline(root, doc.clone(), true).unwrap();
        assert_eq!(saved["synced_nav_count"], 2);
        let read_back = read_outline(root).unwrap();
        assert_eq!(read_back["exists"], true);

        // Deterministic skeleton generation works without AI configured.
        let gen_all = generate_manuscript(root, Some(doc.clone()), "all", None, None, false, None).unwrap();
        let items = gen_all["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items[0]["generated_content"]
            .as_str()
            .unwrap()
            .contains("ガイド%20応用/設定.md"));

        // Section merge replaces matching section cleanly.
        let sec_id = doc.nodes[0].children[0].id.clone();
        let gen_sec =
            generate_manuscript(root, Some(doc.clone()), "section", Some(&sec_id), None, false, None).unwrap();
        let sec_item = &gen_sec["items"][0];
        assert_eq!(sec_item["page"], "index.md");
        assert!(sec_item["generated_content"].as_str().unwrap().contains("## 特徴"));

        // Unconfigured AI returns actionable recovery guidance.
        let ai_err = suggest_outline(root, "full", Some("テスト"), None, None).unwrap_err();
        assert!(ai_err.contains("AI接続が未設定です"));
        let gen_ai_err = generate_manuscript(root, Some(doc), "all", None, None, true, None).unwrap_err();
        assert!(gen_ai_err.contains("AI接続が未設定です"));
    }

    #[test]
    fn outline_ai_suggest_expand_and_generate_in_subfolder_workspace() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("sub/docs")).unwrap();
        fs::write(
            root.join("manual_setting.json"),
            serde_json::json!({
                "docs": "sub/docs",
                "output": "site",
                "connection_type": "local_llm",
                "endpoint_url": "http://127.0.0.1:11434/v1",
                "model": "mock-model",
                "mkdocs": { "site_name": "サブフォルダ検証" }
            })
            .to_string(),
        )
        .unwrap();

        let mut call_idx = 0usize;
        let mut fake_ai = |prompt: &str, _schema: &Value| -> Result<Value, String> {
            call_idx += 1;
            match call_idx {
                1 => {
                    assert!(prompt.contains("初心者向けマニュアル"));
                    Ok(serde_json::json!({
                        "title": "AI提案マニュアル",
                        "nodes": [
                            {
                                "title": "はじめに",
                                "note": "製品の目的を説明する",
                                "kind": "page",
                                "page": "index.md",
                                "children": [
                                    { "title": "主な特長", "note": "安全なAI編集", "kind": "heading", "page": "", "children": [] }
                                ]
                            },
                            {
                                "title": "基本操作",
                                "note": "起動から保存まで",
                                "kind": "page",
                                "page": "guide/basic.md",
                                "children": [
                                    { "title": "保存の手順", "note": "Ctrl+Sで保存", "kind": "heading", "page": "", "children": [] }
                                ]
                            }
                        ]
                    }))
                }
                2 => Ok(serde_json::json!({
                    "children": [
                        { "title": "自動保存のしくみ", "note": "入力後自動で保存", "kind": "point" }
                    ]
                })),
                3 => {
                    assert!(prompt.contains("guide/basic.md"));
                    Ok(serde_json::json!({
                        "content": "# はじめに\n\nこのマニュアルでは製品の概要を説明します。\n\n## 主な特長\n\n安全に編集できます。続いて [基本操作](guide/basic.md) を参照してください。\n"
                    }))
                }
                _ => {
                    assert!(prompt.contains("../index.md"));
                    Ok(serde_json::json!({
                        "content": "# 基本操作\n\n起動から保存までの流れです（[はじめに](../index.md)）。\n\n## 保存の手順\n\n1. `Ctrl+S` を押して保存します。\n"
                    }))
                }
            }
        };

        let suggested =
            suggest_outline_with(root, "full", Some("初心者向けマニュアル"), None, None, &mut fake_ai)
                .unwrap();
        let mut outline_doc: OutlineDocument =
            serde_json::from_value(suggested["outline"].clone()).unwrap();
        assert_eq!(outline_doc.title, "AI提案マニュアル");
        assert_eq!(outline_doc.nodes.len(), 2);

        let target_heading_id = outline_doc.nodes[1].children[0].id.clone();
        let expanded = suggest_outline_with(
            root,
            "expand",
            None,
            Some(outline_doc.clone()),
            Some(&target_heading_id),
            &mut fake_ai,
        )
        .unwrap();
        let extra_children: Vec<OutlineNode> =
            serde_json::from_value(expanded["children"].clone()).unwrap();
        assert_eq!(extra_children.len(), 1);
        outline_doc.nodes[1].children[0].children.extend(extra_children);

        let generated = generate_manuscript_with(
            root,
            Some(outline_doc.clone()),
            "all",
            None,
            Some("丁寧な口調で"),
            true,
            None,
            &mut fake_ai,
        )
        .unwrap();
        let items = generated["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items[0]["generated_content"]
            .as_str()
            .unwrap()
            .contains("[基本操作](guide/basic.md)"));

        let applied = apply_generated_pages(
            root,
            &[
                ApplyGeneratedPageItem {
                    page: "index.md".into(),
                    content: items[0]["generated_content"].as_str().unwrap().to_string(),
                    revision: items[0]["existing_revision"].as_str().map(str::to_owned),
                },
                ApplyGeneratedPageItem {
                    page: "guide/basic.md".into(),
                    content: items[1]["generated_content"].as_str().unwrap().to_string(),
                    revision: items[1]["existing_revision"].as_str().map(str::to_owned),
                },
            ],
            Some(outline_doc),
            true,
        )
        .unwrap();
        assert_eq!(applied["saved_pages"].as_array().unwrap().len(), 2);
        // Also verify Windows verbatim (\\?\) canonical root path + subfolder docs + Japanese/spaces.
        let verbatim_root = root.canonicalize().unwrap();
        let verbatim_imported = import_existing_outline(&verbatim_root).unwrap();
        assert_eq!(verbatim_imported["imported_pages"], 2);
    }

    #[test]
    fn outline_status_assets_presets_single_page_import_and_ai_review() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("docs/運用 ガイド")).unwrap();
        fs::write(
            root.join("manual_setting.json"),
            r#"{"docs":"docs","output":"site","connection_type":"none","mkdocs":{"site_name":"拡張テスト"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("docs/運用 ガイド/手順.md"),
            "# 運用手順\n\n## 事前確認\n\n環境を確認します。\n\n### 権限チェック\n\n管理者権限が必要です。\n",
        )
        .unwrap();

        // Presets
        for preset in ["standard", "procedure", "admin", "faq"] {
            let tpl = build_starter_template(root, Some("テストアプリ"), Some(preset)).unwrap();
            let nodes = tpl["outline"]["nodes"].as_array().unwrap();
            assert_eq!(nodes.len(), 4);
        }

        // Single-page import with Japanese + space path & heading_positions
        let single = import_single_page_outline(root, "運用 ガイド/手順.md").unwrap();
        assert_eq!(single["title"], "運用手順");
        assert_eq!(single["children"].as_array().unwrap().len(), 1);
        let positions = single["page_states"]["運用 ガイド/手順.md"]["heading_positions"]
            .as_array()
            .unwrap();
        assert!(positions.iter().any(|p| p["title"] == "事前確認" && p["level"] == 2));

        // Status & assets roundtrip + deterministic skeleton output
        let doc = OutlineDocument {
            version: 1,
            title: "拡張テスト".into(),
            updated_at: String::new(),
            root_style: Some(OutlineNodeStyle {
                border_color: Some("#3b82f6".into()),
                bg_color: None,
                text_color: Some("#f8fafc".into()),
                font_size: Some("lg".into()),
                card_size: Some("lg".into()),
                x: Some(120),
                y: Some(80),
            }),
            nodes: vec![OutlineNode {
                id: "p1".into(),
                title: "運用手順".into(),
                note: String::new(),
                kind: "page".into(),
                page: Some("運用 ガイド/手順.md".into()),
                collapsed: false,
                status: "review".into(),
                assets: vec!["assets/main.png".into(), "設定画面のスクショ".into()],
                tags: vec!["important".into(), "screenshot".into()],
                style: Some(OutlineNodeStyle {
                    border_color: Some("#ef4444".into()),
                    bg_color: Some("#ef4444".into()),
                    text_color: Some("#fde047".into()),
                    font_size: Some("lg".into()),
                    card_size: Some("lg".into()),
                    x: Some(420),
                    y: Some(160),
                }),
                children: vec![OutlineNode {
                    id: "h1".into(),
                    title: "事前確認".into(),
                    note: "確認事項".into(),
                    kind: "heading".into(),
                    page: None,
                    collapsed: false,
                    status: "done".into(),
                    assets: vec!["assets/check.png".into()],
                    tags: Vec::new(),
                    style: None,
                    children: Vec::new(),
                }],
            }],
        };
        let saved = save_outline(root, doc.clone(), false).unwrap();
        assert_eq!(saved["outline"]["nodes"][0]["status"], "review");
        assert_eq!(saved["outline"]["nodes"][0]["assets"].as_array().unwrap().len(), 2);
        assert_eq!(saved["outline"]["nodes"][0]["tags"].as_array().unwrap().len(), 2);
        assert_eq!(saved["outline"]["nodes"][0]["style"]["border_color"], "#ef4444");
        assert_eq!(saved["outline"]["nodes"][0]["style"]["font_size"], "lg");
        assert_eq!(saved["outline"]["nodes"][0]["style"]["card_size"], "lg");

        let skel = generate_manuscript(root, Some(doc.clone()), "page", Some("p1"), None, false, None).unwrap();
        let md = skel["items"][0]["generated_content"].as_str().unwrap();
        assert!(md.contains("![事前確認](assets/check.png)"));

        // AI review with mock
        let mut mock_review = |prompt: &str, _schema: &Value| -> Result<Value, String> {
            assert!(prompt.contains("運用手順"));
            Ok(json!({
                "summary": "全体構成は良好ですが、復旧手順の追加を推奨します。",
                "strengths": ["手順が明確"],
                "gaps": ["エラー発生時の復旧手順が不足"],
                "duplicates": [],
                "flow_suggestions": ["事前確認の前に全体像を追加"]
            }))
        };
        let review = review_outline_with(root, Some(doc), &mut mock_review).unwrap();
        assert_eq!(review["gaps"].as_array().unwrap().len(), 1);
    }
}
