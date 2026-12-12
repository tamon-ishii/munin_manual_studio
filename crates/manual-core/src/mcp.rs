use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::{self, BufRead, Write},
    path::Path,
};

pub const FLAG: &str = "--studio-mcp";
pub const OUTLINE_DRAFT_PREFIX: &str = "outline-draft:";
const NAME: &str = "munin-studio";
const PROTOCOL_VERSION: &str = "2025-11-25";

pub(crate) fn outline_agent_args(
    agent: &str,
    root: &Path,
    draft_path: &Path,
) -> Result<Vec<String>, String> {
    if !matches!(agent, "codex" | "claude") {
        return Ok(Vec::new());
    }
    let root = crate::platform::canonical_clean(root).map_err(|error| error.to_string())?;
    let executable = std::env::current_exe()
        .map(|p| crate::platform::strip_windows_verbatim(&p))
        .map_err(|error| error.to_string())?;
    let command = executable
        .to_str()
        .ok_or("Studio executable path is not UTF-8")?;
    let root_str = root.to_str().ok_or("Studio project path is not UTF-8")?;
    let draft_clean = crate::platform::strip_windows_verbatim(draft_path);
    let draft_str = draft_clean
        .to_str()
        .ok_or("Outline draft path is not UTF-8")?;
    let draft_arg = format!("{OUTLINE_DRAFT_PREFIX}{draft_str}");
    let args = [FLAG, root_str, draft_arg.as_str()];
    if agent == "claude" {
        let config = json!({"mcpServers": { (NAME): {
            "type": "stdio", "command": command, "args": args
        }}});
        return Ok(vec!["--mcp-config".into(), config.to_string()]);
    }
    let mut config = Vec::new();
    for (key, value) in [
        ("command", toml::Value::String(command.into())),
        (
            "args",
            toml::Value::Array(
                args.into_iter()
                    .map(|arg| toml::Value::String(arg.into()))
                    .collect(),
            ),
        ),
        ("enabled", toml::Value::Boolean(true)),
        ("tool_timeout_sec", toml::Value::Integer(190)),
    ] {
        config.extend(["-c".into(), format!("mcp_servers.{NAME}.{key}={value}")]);
    }
    Ok(config)
}

pub(crate) fn terminal_args(
    agent: &str,
    root: &Path,
    mailbox: &Path,
) -> Result<Vec<String>, String> {
    if !matches!(agent, "codex" | "claude") {
        return Ok(Vec::new());
    }
    let root = crate::platform::canonical_clean(root).map_err(|error| error.to_string())?;
    let executable = std::env::current_exe()
        .map(|p| crate::platform::strip_windows_verbatim(&p))
        .map_err(|error| error.to_string())?;
    let command = executable
        .to_str()
        .ok_or("Studio executable path is not UTF-8")?;
    let root = root.to_str().ok_or("Studio project path is not UTF-8")?;
    let mailbox = mailbox
        .to_str()
        .ok_or("Studio insertion path is not UTF-8")?;
    let args = [FLAG, root, mailbox];
    if agent == "claude" {
        let config = json!({"mcpServers": { (NAME): {
            "type": "stdio", "command": command, "args": args
        }}});
        return Ok(vec!["--mcp-config".into(), config.to_string()]);
    }
    let mut config = Vec::new();
    for (key, value) in [
        ("command", toml::Value::String(command.into())),
        (
            "args",
            toml::Value::Array(
                args.into_iter()
                    .map(|arg| toml::Value::String(arg.into()))
                    .collect(),
            ),
        ),
        ("enabled", toml::Value::Boolean(true)),
        ("tool_timeout_sec", toml::Value::Integer(190)),
    ] {
        config.extend(["-c".into(), format!("mcp_servers.{NAME}.{key}={value}")]);
    }
    Ok(config)
}

pub fn run(root: &Path, mailbox_or_draft: Option<&Path>) -> Result<(), String> {
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    if !root.is_dir() {
        return Err("Studio project must be a directory".into());
    }
    let (mailbox, draft_path) = match mailbox_or_draft.and_then(|p| p.to_str()) {
        Some(raw) if raw.starts_with(OUTLINE_DRAFT_PREFIX) => {
            let path_str = raw.trim_start_matches(OUTLINE_DRAFT_PREFIX);
            (None, Some(std::path::PathBuf::from(path_str)))
        }
        _ => (mailbox_or_draft, None),
    };
    serve(
        &root,
        mailbox,
        draft_path.as_deref(),
        io::stdin().lock(),
        io::stdout().lock(),
    )
    .map_err(|error| error.to_string())
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object", "properties": properties, "required": required,
            "additionalProperties": false
        }
    })
}

fn tools(insertion: bool, draft_mode: bool) -> Vec<Value> {
    let path = json!({"type": "string", "description": "Path relative to the Studio project"});
    let mut tools = vec![
        tool(
            "windows",
            "List windows available for MarkIts capture.",
            json!({}),
            &[],
        ),
        tool(
            "capture",
            "Capture a window to a new PNG in the Studio project.",
            json!({
                "window": {"type": "string", "description": "ID from the windows tool"},
                "output": path, "detect_ui": {"type": "boolean", "default": true}
            }),
            &["window", "output"],
        ),
        tool(
            "inspect",
            "Read image dimensions and MarkIts UI metadata.",
            json!({"image": path}),
            &["image"],
        ),
        tool(
            "attach-uimap",
            "Embed a UIMap JSON file in a new MarkIts-editable PNG without modifying the input image.",
            json!({"image":path,"uimap":path,"output":path}),
            &["image","uimap","output"],
        ),
        tool(
            "register-capture",
            "Register an original PNG in Studio Capture Resources, preserving any MarkIts UIMap and operation metadata.",
            json!({"image":path,"name":{"type":"string"}}),
            &["image"],
        ),
        tool(
            "annotate",
            "Render MarkIts annotations into a new project PNG.",
            json!({
                "image": path, "output": path, "scene": {"type": "object"},
                "crop_margin": {"type": "integer", "minimum": 0, "maximum": 4096},
                "strip_metadata": {"type": "boolean"}
            }),
            &["image", "output", "scene"],
        ),
        tool(
            "operations-schema",
            "Read the MarkIts operation script schema.",
            json!({}),
            &[],
        ),
        tool(
            "operations-validate",
            "Validate a MarkIts operation script.",
            json!({"script": {"type": "object"}}),
            &["script"],
        ),
        tool(
            "operations-inspect",
            "Read the MarkIts recording or script embedded in a PNG.",
            json!({
                "image": path, "script_only": {"type": "boolean"}
            }),
            &["image"],
        ),
        tool(
            "operations-run",
            "Execute a validated MarkIts operation script against a live window and capture screenshots with embedded operation metadata.",
            json!({
                "window": {"type": "string", "description": "Current window ID from the windows tool"},
                "output": path,
                "script": {"type": "object", "description": "Validated operation script"},
                "return_failure": {"type": "boolean", "description": "Return partial failure manifest instead of an error"}
            }),
            &["window", "output", "script"],
        ),
        tool(
            "operations-resume",
            "Resume a failed MarkIts operation script from its checkpoint after checking the target app state.",
            json!({
                "window": {"type": "string", "description": "Current window ID from the windows tool"},
                "output": path,
                "script": {"type": "object", "description": "Operation script matching completed steps"},
                "retry_failed": {"type": "boolean", "description": "Confirm retrying the failed step"},
                "return_failure": {"type": "boolean"}
            }),
            &["window", "output", "script", "retry_failed"],
        ),
        tool(
            "find-images",
            "Find project images by name, path or manuscript usage. Returns up to 50 matches.",
            json!({"query":{"type":"string"}}),
            &[],
        ),
    ];
    if insertion {
        tools.push(tool(
            "annotate-and-insert",
            "Annotate an existing screenshot and insert the new PNG at the current manuscript cursor. Leaves the manuscript unsaved.",
            json!({
                "image": path, "output": path, "scene": {"type": "object"},
                "crop_margin": {"type": "integer", "minimum": 0, "maximum": 4096},
                "strip_metadata": {"type": "boolean"},
                "alt": {"type": "string", "description": "Image description for the manuscript"}
            }),
            &["image", "output", "scene"],
        ));
        tools.extend([
            tool("active-editor", "Read the active manuscript, cursor and unsaved state, optionally including the current draft.", json!({"include_content":{"type":"boolean"}}), &[]),
            tool("insert-image", "Insert a project PNG/JPEG or a registered capture resource at the manuscript cursor. Supply exactly one of image or resource_id.",
                json!({"image":path,"resource_id":{"type":"string"},"alt":{"type":"string"}}), &[]),
            tool("preview-edit", "Review proposed Markdown edits in Studio and apply only the changes approved by the user, without saving.",
                json!({"page":{"type":"string"},"before":{"type":"string","description":"Exact draft from active-editor"},"after":{"type":"string"}}),
                &["page","before","after"]),
            tool("proofread", "Open Studio's proofreading diff. Supply up to three independent full Markdown drafts, keyed by skill ID. The user can mix changes from the drafts or keep the original per diff block. Applies only selected changes and leaves the document unsaved.",
                json!({
                    "page":{"type":"string","description":"Page from active-editor"},
                    "before":{"type":"string","description":"Exact draft from active-editor with include_content enabled"},
                    "drafts":{"type":"object","description":"Map of proofreading skill IDs to full Markdown drafts. Use proofreading-skills to list IDs and proofread-text to generate drafts.","minProperties":1,"maxProperties":3,"additionalProperties":{"type":"string"}}
                }),
                &["page","before","drafts"]),
        ]);
    }
    tools.extend([
        tool("import-generated-image", "Import an image already generated by the connected MCP client into the Studio generated image library. Returns its project-relative path for insert-image.",
            json!({"image":{"type":"string","description":"Project-relative image path"},"description":{"type":"string"}}),
            &["image"]),
        tool("proofreading-skills", "List built-in and project-defined proofreading skills and their editorial rules.", json!({}), &[]),
        tool("proofread-text", "Use Studio's configured AI to proofread Markdown using a skill from proofreading-skills. Returns revised Markdown without opening a review window or editing the manuscript.",
            json!({"source":{"type":"string","description":"Original Markdown"},"skill":{"type":"string","description":"Proofreading skill ID"}}),
            &["source","skill"]),
        tool("project-glossary", "List project terminology and preferred UI/style wording from .munin/glossary.json.",
            json!({"query":{"type":"string","description":"Optional substring filter"},"category":{"type":"string","description":"Optional category: ui, term, or style"}}),
            &[]),
        tool("upsert-glossary-term", "Add a new term or merge avoid variants/note into an existing term in .munin/glossary.json without deleting existing terms.",
            json!({
                "preferred":{"type":"string","description":"Canonical preferred wording"},
                "avoid":{"type":"array","items":{"type":"string"},"description":"Optional variants to avoid"},
                "category":{"type":"string","description":"Optional category: ui, term, or style"},
                "note":{"type":"string","description":"Optional editorial note"},
                "case_sensitive":{"type":"boolean","description":"Whether matching is case-sensitive"}
            }),
            &["preferred"]),
        tool("check-manuscript", "Run manuscript quality checks including broken links, missing images, MarkIts annotation/UIMap consistency, glossary violations, and unresolved ai-note comments.",
            json!({"page":{"type":"string","description":"Optional single manuscript path to check"}}),
            &[]),
        tool("draft-from-recording", "Generate a procedural Markdown draft from MarkIts operation recordings, scripts, annotations, or UIMap metadata embedded in a PNG or capture resource.",
            json!({"image":path,"resource_id":{"type":"string"},"page":{"type":"string"},"title":{"type":"string"}}),
            &[]),
        tool("analyze-app-impact", "Analyze Git diffs in the target application repository and list impacted manual pages and screenshots.",
            json!({"repo_path":{"type":"string","description":"Repository path (defaults to Studio project root)"},"base_ref":{"type":"string","description":"Git base ref such as HEAD~1 or a tag"}}),
            &[]),
        tool("fact-check-manuscript", "Verify commands, flags, paths, and quoted UI labels in a manuscript against source files and MarkIts UIMaps.",
            json!({"page":{"type":"string","description":"Manuscript path to audit"},"source_dir":{"type":"string","description":"Optional application source directory"}}),
            &["page"]),
        tool("project-overview", "Return project-wide manual structure, page headings, audience tags, orphan pages, duplicate headings, and warning counts.",
            json!({}),
            &[]),
        tool("translation-diff-plan", "Extract Git diffs from a source-language page and produce a differential synchronization plan for the target translation page.",
            json!({"source_page":{"type":"string"},"target_page":{"type":"string"},"base_ref":{"type":"string"},"target_language":{"type":"string"}}),
            &["source_page","target_page"]),
        tool("outline-read", "Read the current project outline (.munin/outline.json), existing page states, and heading positions.",
            json!({}),
            &[]),
        tool("outline-context", "Read project context needed to design a manual outline: brief, application context, glossary, existing pages/headings, and current outline.",
            json!({"query":{"type":"string","description":"Optional topic or user request for glossary matching"}}),
            &[]),
        tool("outline-import-existing", "Import heading structure from existing Markdown manuscripts in the project into an outline.",
            json!({"save":{"type":"boolean","description":"When true, also save the imported outline to .munin/outline.json"}}),
            &[]),
        tool("outline-template", "Generate a starter manual outline template (standard, procedure, admin, or faq).",
            json!({"topic":{"type":"string"},"preset":{"type":"string","description":"standard, procedure, admin, or faq"}}),
            &[]),
        tool("outline-generate-skeleton", "Generate deterministic Markdown heading skeleton drafts from the current outline without calling an LLM.",
            json!({"scope":{"type":"string","description":"all, page, or section"},"target_id":{"type":"string"}}),
            &[]),
        tool("mindmap-read", "Read the current project mind map (.munin/outline.json), including center theme title, root_style, and hierarchical nodes (theme/topic/subtopic/memo) with tags and styles.",
            json!({}),
            &[]),
    ]);
    if draft_mode {
        tools.extend([
            tool("outline-propose-draft", "Submit a proposed full manual outline draft (title and hierarchical nodes array of sections/pages/headings/points) for Studio preview without overwriting .munin/outline.json.",
                json!({
                    "title":{"type":"string","description":"Manual title"},
                    "nodes":{"type":"array","items":{"type":"object"},"description":"Top-level outline nodes (kind: page or section, with title, note, optional page .md filename, and nested children headings/points)"}
                }),
                &["title","nodes"]),
            tool("outline-propose-children", "Submit proposed child outline items (headings or points) for a target node without overwriting .munin/outline.json.",
                json!({
                    "target_id":{"type":"string","description":"Target node ID being expanded"},
                    "children":{"type":"array","items":{"type":"object"},"description":"Proposed child items (kind: heading or point, with title, note, optional children)"},
                    "inside_page":{"type":"boolean","description":"Whether the target node is inside a page"}
                }),
                &["target_id","children"]),
        ]);
    } else {
        tools.extend([
            tool("outline-save", "Validate, normalize, and save the project manual outline to .munin/outline.json (optionally syncing publication nav).",
                json!({
                    "title":{"type":"string","description":"Manual title"},
                    "nodes":{"type":"array","items":{"type":"object"},"description":"Top-level outline nodes (kind: page or section, with title, note, optional page .md filename, and nested children)"},
                    "sync_nav":{"type":"boolean","description":"Also synchronize publication nav in manual_setting.json"}
                }),
                &["title","nodes"]),
            tool("outline-add-children", "Append child nodes (headings, points, or pages) under an existing outline node by target_id and save .munin/outline.json.",
                json!({
                    "target_id":{"type":"string","description":"Target node ID"},
                    "children":{"type":"array","items":{"type":"object"},"description":"Child items to append"}
                }),
                &["target_id","children"]),
            tool("mindmap-save", "Save the entire project mind map (center theme title, optional root_style, and hierarchical nodes) to .munin/outline.json.",
                json!({
                    "title":{"type":"string","description":"Center theme title"},
                    "root_style":{"type":"object","description":"Optional style for root node (border_color, bg_color, text_color, font_size: sm|md|lg, card_size: sm|md|lg, x, y)"},
                    "nodes":{"type":"array","items":{"type":"object"},"description":"Top-level mind map nodes (kind: theme|topic|subtopic|memo or section|page|heading|point, title, note, status, tags, style, children)"}
                }),
                &["title","nodes"]),
            tool("mindmap-add-nodes", "Add one or more mind map nodes under parent_id (omit or pass \"root\" for top-level) and save .munin/outline.json.",
                json!({
                    "parent_id":{"type":"string","description":"Parent node ID, or \"root\" / omitted for top-level"},
                    "nodes":{"type":"array","items":{"type":"object"},"description":"Nodes to add (kind: theme|topic|subtopic|memo, title, note, status, tags, style, children)"}
                }),
                &["nodes"]),
            tool("mindmap-update-node", "Partially update a mind map node (or \"root\" for center theme): title, note, kind, status, tags/add_tags/remove_tags, style (colors, sizes, free x/y), or reset_style.",
                json!({
                    "node_id":{"type":"string","description":"Target node ID, or \"root\" for center theme"},
                    "title":{"type":"string"},
                    "note":{"type":"string"},
                    "kind":{"type":"string","description":"theme|topic|subtopic|memo (or section|page|heading|point)"},
                    "status":{"type":"string","description":"empty, todo, draft, review, or done"},
                    "collapsed":{"type":"boolean"},
                    "tags":{"type":"array","items":{"type":"string"},"description":"Replace all tags"},
                    "add_tags":{"type":"array","items":{"type":"string"},"description":"Tags to add (e.g. important, screenshot, check, updated, warning)"},
                    "remove_tags":{"type":"array","items":{"type":"string"},"description":"Tags to remove"},
                    "style":{"type":"object","description":"Partial style fields to merge (border_color, bg_color, text_color, font_size, card_size, x, y)"},
                    "reset_style":{"type":"boolean","description":"Reset colors/sizes while preserving free x/y coordinates"}
                }),
                &["node_id"]),
            tool("mindmap-move-nodes", "Move one or more mind map nodes before/inside/after target_id (or to \"root\" for top-level) and save .munin/outline.json.",
                json!({
                    "node_ids":{"type":"array","items":{"type":"string"},"description":"Node IDs to move"},
                    "target_id":{"type":"string","description":"Destination node ID, or \"root\" for top-level"},
                    "position":{"type":"string","description":"before, inside (default), or after"}
                }),
                &["node_ids","target_id"]),
            tool("mindmap-delete-nodes", "Delete one or more mind map nodes by ID and save .munin/outline.json.",
                json!({
                    "node_ids":{"type":"array","items":{"type":"string"},"description":"Node IDs to delete"}
                }),
                &["node_ids"]),
            tool("mindmap-style-by-kind", "Apply a shared appearance style (colors and sizes) to all mind map nodes of a given kind (root, theme, topic, subtopic, or memo), preserving free x/y positions.",
                json!({
                    "kind":{"type":"string","description":"root, theme (section), topic (page), subtopic (heading), or memo (point)"},
                    "style":{"type":"object","description":"Appearance style (border_color, bg_color, text_color, font_size, card_size)"},
                    "reset":{"type":"boolean","description":"When true, reset appearance to default for all nodes of this kind"}
                }),
                &["kind"]),
        ]);
    }
    tools
}

fn call_tool(
    root: &Path,
    mailbox: Option<&Path>,
    draft_path: Option<&Path>,
    catalog: &[Value],
    params: &Value,
) -> Result<Value, (i32, &'static str)> {
    let name = params["name"]
        .as_str()
        .ok_or((-32602, "Tool name is required"))?;
    let tool = catalog
        .iter()
        .find(|tool| tool["name"] == name)
        .ok_or((-32602, "Unknown tool"))?;
    let mut request = match params.get("arguments") {
        None => serde_json::Map::new(),
        Some(Value::Object(arguments)) => arguments.clone(),
        _ => return Err((-32602, "Tool arguments must be an object")),
    };
    let schema = &tool["inputSchema"];
    let required = schema["required"].as_array().unwrap();
    if required
        .iter()
        .any(|key| !request.contains_key(key.as_str().unwrap()))
        || request
            .keys()
            .any(|key| schema["properties"].get(key).is_none())
    {
        return Err((-32602, "Missing or unknown tool arguments"));
    }
    for (key, value) in &request {
        let valid = match schema["properties"][key]["type"].as_str() {
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("object") => value.is_object(),
            Some("array") => {
                let item_type = schema["properties"][key]["items"]["type"].as_str();
                value.as_array().is_some_and(|items| match item_type {
                    Some("object") => items.iter().all(|v| v.is_object()),
                    Some("string") | None => items.iter().all(|v| v.is_string()),
                    _ => true,
                })
            }
            Some("integer") => value.as_u64().is_some_and(|number| number <= 4096),
            _ => false,
        };
        if !valid {
            return Err((-32602, "Invalid tool argument"));
        }
    }
    request.insert("root".into(), json!(root));
    request.insert("action".into(), json!(name));
    let request = Value::Object(request);
    let outcome = match name {
        "windows" | "capture" | "operations-run" | "operations-resume" => crate::terminal_tools::invoke_isolated(root, &request),
        "annotate-and-insert" => annotate_and_insert(root, mailbox, request),
        "active-editor" => editor_request(mailbox, name, &request, 10),
        "insert-image" => insert_image(root, mailbox, &request),
        "preview-edit"
            if request["before"].as_str().unwrap().len() > 250_000
                || request["after"].as_str().unwrap().len() > 250_000 =>
        {
            Err("Diff exceeds the 250 kB review limit".into())
        }
        "preview-edit" => editor_request(mailbox, name, &request, 180),
        "proofread" => {
            let drafts = request["drafts"].as_object().unwrap();
            if drafts.is_empty() || drafts.len() > 3 || drafts.iter().any(|(id, value)| {
                id.trim().is_empty() || id.len() > 64 || !value.as_str().is_some_and(|draft| draft.len() <= 250_000)
            }) || request["before"].as_str().unwrap().len() > 250_000 {
                Err("Supply one to three proofreading drafts, each at most 250 kB.".into())
            } else {
                editor_request(mailbox, name, &request, 600)
            }
        }
        "proofreading-skills" => crate::selection_ai::proofreading_profiles(root).map(|skills| json!({"skills":skills})),
        "import-generated-image" => crate::image_generation::import_generated(root, request["image"].as_str().unwrap(), request["description"].as_str().unwrap_or("")),
        "proofread-text" if mailbox.is_some() => editor_request(mailbox, name, &request, 600),
        "proofread-text" => crate::selection_ai::proofread(root, request["source"].as_str().unwrap(), request["skill"].as_str().unwrap()),
        "project-glossary" => crate::glossary::query(root, request["query"].as_str().unwrap_or_default(), request["category"].as_str()),
        "upsert-glossary-term" => {
            let avoid: Vec<String> = request["avoid"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            crate::glossary::upsert_term(
                root,
                request["preferred"].as_str().unwrap(),
                &avoid,
                request["category"].as_str(),
                request["note"].as_str(),
                request["case_sensitive"].as_bool(),
            )
        }
        "check-manuscript" => crate::quality::check_page(root, request["page"].as_str()),
        "draft-from-recording" => crate::operation_draft::generate(root, request["image"].as_str(), request["resource_id"].as_str(), request["page"].as_str(), request["title"].as_str(), false),
        "analyze-app-impact" => crate::impact_analyzer::analyze(root, request["repo_path"].as_str(), request["base_ref"].as_str()),
        "fact-check-manuscript" => crate::fact_check::audit_manuscript(root, request["page"].as_str().unwrap(), request["source_dir"].as_str()),
        "project-overview" => crate::project_dashboard::overview(root),
        "translation-diff-plan" => crate::derivative::translation_diff_plan(root, request["source_page"].as_str().unwrap(), request["target_page"].as_str().unwrap(), request["base_ref"].as_str(), request["target_language"].as_str(), false),
        "find-images" => find_images(root, request["query"].as_str().unwrap_or_default()),
        "outline-read" | "mindmap-read" => crate::outline_authoring::read_outline(root),
        "outline-context" => crate::outline_authoring::collect_outline_context(root, request["query"].as_str()),
        "outline-import-existing" => {
            let imported = crate::outline_authoring::import_existing_outline(root);
            if request["save"].as_bool() == Some(true) {
                imported.and_then(|val| {
                    let doc: crate::outline_authoring::OutlineDocument =
                        serde_json::from_value(val["outline"].clone()).map_err(|e| e.to_string())?;
                    crate::outline_authoring::save_outline(root, doc, false)
                })
            } else {
                imported
            }
        }
        "outline-template" => crate::outline_authoring::build_starter_template(
            root,
            request["topic"].as_str(),
            request["preset"].as_str(),
        ),
        "outline-generate-skeleton" => crate::outline_authoring::generate_manuscript(
            root,
            None,
            request["scope"].as_str().unwrap_or("all"),
            request["target_id"].as_str(),
            None,
            false,
            None,
        ),
        "outline-save" => crate::outline_authoring::save_outline_from_mcp(
            root,
            request["title"].as_str().unwrap_or(""),
            request["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]),
            request["sync_nav"].as_bool().unwrap_or(false),
        ),
        "outline-add-children" => crate::outline_authoring::add_children_from_mcp(
            root,
            request["target_id"].as_str().unwrap_or(""),
            request["children"].as_array().map(Vec::as_slice).unwrap_or(&[]),
        ),
        "mindmap-save" => crate::outline_authoring::mindmap_save_from_mcp(
            root,
            request["title"].as_str().unwrap_or(""),
            &request["root_style"],
            request["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]),
        ),
        "mindmap-add-nodes" => crate::outline_authoring::mindmap_add_nodes_from_mcp(
            root,
            request["parent_id"].as_str(),
            request["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]),
        ),
        "mindmap-update-node" => crate::outline_authoring::mindmap_update_node_from_mcp(root, &request),
        "mindmap-move-nodes" => {
            let ids: Vec<String> = request["node_ids"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            crate::outline_authoring::mindmap_move_nodes_from_mcp(
                root,
                &ids,
                request["target_id"].as_str().unwrap_or(""),
                request["position"].as_str().unwrap_or("inside"),
            )
        }
        "mindmap-delete-nodes" => {
            let ids: Vec<String> = request["node_ids"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            crate::outline_authoring::mindmap_delete_nodes_from_mcp(root, &ids)
        }
        "mindmap-style-by-kind" => crate::outline_authoring::mindmap_style_by_kind_from_mcp(
            root,
            request["kind"].as_str().unwrap_or(""),
            &request["style"],
            request["reset"].as_bool().unwrap_or(false),
        ),
        "outline-propose-draft" => match draft_path {
            Some(path) => crate::outline_authoring::propose_draft_to_file(
                root,
                path,
                request["title"].as_str().unwrap_or(""),
                request["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]),
            ),
            None => Err("outline-propose-draft is only available in outline draft sessions".into()),
        },
        "outline-propose-children" => match draft_path {
            Some(path) => crate::outline_authoring::propose_children_to_file(
                root,
                path,
                request["target_id"].as_str().unwrap_or(""),
                request["children"].as_array().map(Vec::as_slice).unwrap_or(&[]),
                request["inside_page"].as_bool().unwrap_or(true),
            ),
            None => Err("outline-propose-children is only available in outline draft sessions".into()),
        },
        _ => crate::terminal_tools::execute(&request),
    };
    Ok(match outcome {
        Ok(value) => json!({"content": [{"type": "text", "text": value.to_string()}]}),
        Err(error) => json!({"content": [{"type": "text", "text": error}], "isError": true}),
    })
}

fn annotate_and_insert(
    root: &Path,
    mailbox: Option<&Path>,
    mut request: Value,
) -> Result<Value, String> {
    let mailbox = mailbox
        .filter(|path| path.is_dir())
        .ok_or("Studio insertion session has ended")?;
    let (_, path) = image_path(root, request["output"].as_str().unwrap())?;
    request["action"] = json!("annotate");
    crate::terminal_tools::execute(&request)?;
    editor_request(
        Some(mailbox),
        "insert-image",
        &json!({"path": path, "alt": request["alt"]}),
        10,
    )
    .map_err(|error| format!("{error} Annotated PNG saved at {path}."))
}

fn image_path(root: &Path, input: &str) -> Result<(std::path::PathBuf, String), String> {
    let output = crate::config::project_path(root, input)?;
    let relative = output
        .strip_prefix(root)
        .map_err(|error| error.to_string())?;
    let path = relative
        .to_str()
        .ok_or("Output path is not UTF-8")?
        .replace('\\', "/");
    if path.contains(['\r', '\n', '<', '>']) {
        return Err("Output path cannot be used in a Markdown image".into());
    }
    Ok((output, path))
}

fn insert_image(root: &Path, mailbox: Option<&Path>, request: &Value) -> Result<Value, String> {
    let path = match (request["image"].as_str(), request["resource_id"].as_str()) {
        (Some(path), None) => path.to_string(),
        (None, Some(id)) => crate::capture_resources::generate(root, id, None, None)?.path,
        _ => return Err("Supply exactly one of image or resource_id".into()),
    };
    let (file, path) = image_path(root, &path)?;
    image::image_dimensions(file).map_err(|error| format!("Cannot read project image: {error}"))?;
    editor_request(
        mailbox,
        "insert-image",
        &json!({"path":path,"alt":request["alt"]}),
        10,
    )
}

fn editor_request(
    mailbox: Option<&Path>,
    action: &str,
    args: &Value,
    seconds: u64,
) -> Result<Value, String> {
    crate::mcp_insert::request(
        mailbox.ok_or("Studio editor session is unavailable")?,
        action,
        args,
        seconds,
    )
}

fn item_matches_query(item: &Value, query: &str) -> bool {
    ["name", "path", "id"].iter().any(|key| {
        item[*key]
            .as_str()
            .unwrap_or_default()
            .to_lowercase()
            .contains(query)
    }) || item["derived"].as_array().is_some_and(|derived| {
        derived.iter().any(|entry| {
            entry["path"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .contains(query)
        })
    }) || item["usages"].as_array().is_some_and(|usages| {
        usages.iter().any(|usage| {
            usage["page"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .contains(query)
                || usage["path"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(query)
        })
    })
}

fn find_images(root: &Path, query: &str) -> Result<Value, String> {
    let resources = crate::resources::list(root)?;
    let captures = crate::capture_resources::list(root)?;
    let query = query.trim().to_lowercase();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut matched: Vec<Value> = Vec::new();

    for item in captures["items"].as_array().into_iter().flatten() {
        if !item_matches_query(item, &query) {
            continue;
        }
        if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
            seen_ids.insert(id.to_string());
        }
        let mut first_path = item["path"].as_str().map(str::to_string);
        if let Some(derived) = item["derived"].as_array() {
            for entry in derived {
                if let Some(p) = entry["path"].as_str().filter(|s| !s.is_empty()) {
                    if first_path.is_none() {
                        first_path = Some(p.to_string());
                    }
                    seen_paths.insert(p.to_string());
                }
            }
        }
        if let Some(usages) = item["usages"].as_array() {
            for usage in usages {
                if let Some(p) = usage["path"].as_str().filter(|s| !s.is_empty()) {
                    if first_path.is_none() {
                        first_path = Some(p.to_string());
                    }
                    seen_paths.insert(p.to_string());
                }
            }
        }
        let usages: Vec<_> = item["usages"]
            .as_array()
            .into_iter()
            .flatten()
            .take(20)
            .map(|usage| json!({"page": usage["page"], "line": usage["line"]}))
            .collect();
        matched.push(json!({
            "name": item["name"],
            "path": first_path,
            "resource_id": item["id"],
            "kind": item["kind"].as_str().unwrap_or("capture-resource"),
            "missing": item["missing"],
            "usages": usages
        }));
    }

    for item in resources["items"].as_array().into_iter().flatten() {
        if !item_matches_query(item, &query) {
            continue;
        }
        let path_str = item["path"].as_str().unwrap_or_default();
        if !path_str.is_empty() && seen_paths.contains(path_str) {
            continue;
        }
        let item_id = item["id"].as_str().map(str::to_string).or_else(|| {
            if path_str.is_empty() {
                None
            } else {
                crate::capture_resources::cached_resource_id(root, path_str)
                    .ok()
                    .flatten()
            }
        });
        if let Some(id) = item_id.as_deref() {
            if seen_ids.contains(id) {
                continue;
            }
        }
        if !path_str.is_empty() {
            seen_paths.insert(path_str.to_string());
        }
        if let Some(id) = &item_id {
            seen_ids.insert(id.clone());
        }
        let usages: Vec<_> = item["usages"]
            .as_array()
            .into_iter()
            .flatten()
            .take(20)
            .map(|usage| json!({"page": usage["page"], "line": usage["line"]}))
            .collect();
        matched.push(json!({
            "name": item["name"],
            "path": item["path"],
            "resource_id": item["id"],
            "kind": item["kind"].as_str().unwrap_or("capture-resource"),
            "missing": item["missing"],
            "usages": usages
        }));
    }

    let truncated = matched.len() > 50;
    matched.truncate(50);
    Ok(json!({"items": matched, "truncated": truncated}))
}

fn serve(
    root: &Path,
    mailbox: Option<&Path>,
    draft_path: Option<&Path>,
    input: impl BufRead,
    mut output: impl Write,
) -> io::Result<()> {
    let catalog = tools(mailbox.is_some(), draft_path.is_some());
    let mut negotiated = false;
    let mut initialized = false;
    for line in input.split(b'\n') {
        let line = line?;
        let request = serde_json::from_slice::<Value>(&line);
        let response = match request {
            Ok(request)
                if request["jsonrpc"] == "2.0"
                    && request["method"].is_string()
                    && request
                        .get("id")
                        .is_none_or(|id| id.is_string() || id.is_i64() || id.is_u64()) =>
            {
                let method = request["method"].as_str().unwrap();
                let Some(id) = request.get("id") else {
                    if method == "notifications/initialized" && negotiated {
                        initialized = true;
                    }
                    continue;
                };
                let result = match method {
                    "initialize" => match request["params"]["protocolVersion"].as_str() {
                        Some(version) => {
                            let version = match version {
                                "2024-11-05" | "2025-03-26" | "2025-06-18" => version,
                                _ => PROTOCOL_VERSION,
                            };
                            negotiated = true;
                            Ok(json!({
                                "protocolVersion": version,
                                "capabilities": {"tools": {}},
                                "serverInfo": {"name": NAME, "version": env!("CARGO_PKG_VERSION")}
                            }))
                        }
                        None => Err((-32602, "Protocol version is required")),
                    },
                    "ping" => Ok(json!({})),
                    "tools/list" if initialized => Ok(json!({"tools": catalog})),
                    "tools/call" if initialized => {
                        call_tool(root, mailbox, draft_path, &catalog, &request["params"])
                    }
                    "tools/list" | "tools/call" => Err((-32002, "Server is not initialized")),
                    _ => Err((-32601, "Method not found")),
                };
                match result {
                    Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                    Err((code, message)) => rpc_error(id, code, message),
                }
            }
            Ok(_) => rpc_error(&Value::Null, -32600, "Invalid request"),
            Err(_) => rpc_error(&Value::Null, -32700, "Parse error"),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn find_images_deduplicates_capture_resource_and_derived_resource_entry() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("docs")).unwrap();

        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([10, 20, 30, 255]));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        let r = crate::capture_resources::register(root, &cursor.into_inner(), "Capture Screen")
            .unwrap();
        let derived = crate::capture_resources::generate(root, &r.id, None, None).unwrap();
        fs::write(
            root.join("docs/index.md"),
            format!("# Index\n\n![Screen](../{})\n", derived.path),
        )
        .unwrap();

        let res = find_images(root, "").unwrap();
        let items = res["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "capture resource and derived PNG must be deduplicated: {items:?}");
        assert_eq!(items[0]["resource_id"], r.id);
        assert_eq!(items[0]["path"], derived.path);
    }

    fn run_mcp_session(root: &Path, draft_path: Option<&Path>, requests: &[Value]) -> Vec<Value> {
        let mut input_bytes = Vec::new();
        for req in requests {
            input_bytes.extend(serde_json::to_vec(req).unwrap());
            input_bytes.push(b'\n');
        }
        let mut out_bytes = Vec::new();
        serve(
            root,
            None,
            draft_path,
            std::io::Cursor::new(input_bytes),
            &mut out_bytes,
        )
        .unwrap();
        String::from_utf8(out_bytes)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect()
    }

    #[test]
    fn mcp_exposes_operation_run_and_resume_tools() {
        let list = tools(false, false);
        let names: Vec<_> = list
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"windows"));
        assert!(names.contains(&"capture"));
        assert!(names.contains(&"operations-validate"));
        assert!(names.contains(&"operations-run"));
        assert!(names.contains(&"operations-resume"));
    }

    #[test]
    fn mcp_outline_draft_and_save_tools_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(
            root.join("manual_setting.json"),
            r#"{"docs":"docs","output":"site","connection_type":"none","mkdocs":{"site_name":"MCPテスト製品"}}"#,
        )
        .unwrap();
        fs::write(root.join("docs/index.md"), "# はじめに\n\n## 概要\n\n本文です。\n").unwrap();

        // 1. Draft mode: outline-context -> outline-propose-draft does NOT touch .munin/outline.json
        let draft_file = dir.path().join("draft.json");
        let draft_responses = run_mcp_session(
            root,
            Some(&draft_file),
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"outline-context","arguments":{"query":"導入"}}}),
                json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"outline-propose-draft","arguments":{
                    "title":"MCP作成マニュアル",
                    "nodes":[{
                        "title":"はじめに",
                        "kind":"page",
                        "page":"index.md",
                        "note":"全体像",
                        "children":[{"title":"特長","kind":"heading","note":"主要機能"}]
                    }]
                }}}),
            ],
        );
        let listed_tools = draft_responses[1]["result"]["tools"].as_array().unwrap();
        assert!(listed_tools.iter().any(|t| t["name"] == "outline-propose-draft"));
        assert!(!listed_tools.iter().any(|t| t["name"] == "outline-save"));

        let ctx_payload: Value =
            serde_json::from_str(draft_responses[2]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(ctx_payload["site_name"], "MCPテスト製品");

        let propose_payload: Value =
            serde_json::from_str(draft_responses[3]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(propose_payload["accepted"], true);
        assert_eq!(propose_payload["page_count"], 1);
        assert!(!root.join(".munin/outline.json").exists());
        assert!(draft_file.is_file());

        // 2. Normal mode: outline-save -> outline-add-children -> outline-read
        let normal_responses = run_mcp_session(
            root,
            None,
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"outline-save","arguments":{
                    "title":"保存マニュアル",
                    "nodes":[{"title":"はじめに","kind":"page","page":"index.md","children":[]}],
                    "sync_nav":true
                }}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"outline-read","arguments":{}}}),
            ],
        );
        let saved_payload: Value =
            serde_json::from_str(normal_responses[1]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(saved_payload["saved"], true);
        assert_eq!(saved_payload["synced_nav_count"], 1);
        assert!(root.join(".munin/outline.json").is_file());

        let node_id = saved_payload["outline"]["nodes"][0]["id"].as_str().unwrap().to_string();
        let add_responses = run_mcp_session(
            root,
            None,
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"outline-add-children","arguments":{
                    "target_id": node_id,
                    "children":[{"title":"クイックスタート","kind":"heading","note":"最初の手順"}]
                }}}),
            ],
        );
        let add_payload: Value =
            serde_json::from_str(add_responses[1]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(add_payload["added_count"], 1);
    }

    #[test]
    fn mcp_mindmap_crud_move_and_style_roundtrip() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(
            root.join("manual_setting.json"),
            r#"{"docs":"docs","output":"published","assets":"docs/assets","targets":["docs"]}"#,
        )
        .unwrap();

        let parse_text = |resp: &Value| -> Value {
            assert!(resp["result"]["isError"].is_null(), "unexpected error: {resp}");
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        };

        // 1. List tools & save initial mind map with root_style and theme/topic/memo nodes
        let r1 = run_mcp_session(
            root,
            None,
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"mindmap-save","arguments":{
                    "title":"製品思考マップ",
                    "root_style":{"border_color":"#3b82f6","font_size":"lg","x":100,"y":120},
                    "nodes":[
                        {"id":"th-1","title":"導入","kind":"theme","tags":["important"],"style":{"x":340,"y":80}},
                        {"id":"tp-1","title":"初期設定","kind":"topic","note":"基本フロー"}
                    ]
                }}}),
                json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"mindmap-add-nodes","arguments":{
                    "parent_id":"tp-1",
                    "nodes":[{"id":"st-1","title":"アカウント作成","kind":"subtopic"},{"id":"mm-1","title":"スクショ候補","kind":"memo","tags":["screenshot"]}]
                }}}),
            ],
        );
        let listed = r1[1]["result"]["tools"].as_array().unwrap();
        for expected in [
            "mindmap-read",
            "mindmap-save",
            "mindmap-add-nodes",
            "mindmap-update-node",
            "mindmap-move-nodes",
            "mindmap-delete-nodes",
            "mindmap-style-by-kind",
        ] {
            assert!(listed.iter().any(|t| t["name"] == expected), "missing tool {expected}");
        }
        let saved = parse_text(&r1[2]);
        assert_eq!(saved["outline"]["root_style"]["font_size"], "lg");
        assert_eq!(saved["outline"]["nodes"][0]["kind"], "section");
        assert_eq!(saved["outline"]["nodes"][1]["kind"], "page");
        let added = parse_text(&r1[3]);
        assert_eq!(added["added_count"], 2);

        // 2. Update node (tags/style/free pos), move node, style-by-kind, delete node, read
        let r2 = run_mcp_session(
            root,
            None,
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mindmap-update-node","arguments":{
                    "node_id":"tp-1",
                    "title":"初期設定ガイド",
                    "add_tags":["check"],
                    "style":{"border_color":"#ef4444","x":420,"y":200}
                }}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"mindmap-move-nodes","arguments":{
                    "node_ids":["tp-1"],
                    "target_id":"th-1",
                    "position":"inside"
                }}}),
                json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"mindmap-style-by-kind","arguments":{
                    "kind":"topic",
                    "style":{"border_color":"#14b8a6","card_size":"lg"}
                }}}),
                json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"mindmap-delete-nodes","arguments":{
                    "node_ids":["mm-1"]
                }}}),
                json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"mindmap-read","arguments":{}}}),
            ],
        );
        let moved = parse_text(&r2[2]);
        assert_eq!(moved["moved_count"], 1);
        let styled = parse_text(&r2[3]);
        assert_eq!(styled["updated_count"], 1);
        let deleted = parse_text(&r2[4]);
        assert_eq!(deleted["deleted_ids"], json!(["mm-1"]));
        let final_map = parse_text(&r2[5]);
        let theme = &final_map["outline"]["nodes"][0];
        assert_eq!(theme["id"], "th-1");
        let topic = &theme["children"][0];
        assert_eq!(topic["id"], "tp-1");
        assert_eq!(topic["title"], "初期設定ガイド");
        assert_eq!(topic["tags"], json!(["check"]));
        // style-by-kind updated border_color & card_size while preserving free x/y coordinates
        assert_eq!(topic["style"]["border_color"], "#14b8a6");
        assert_eq!(topic["style"]["card_size"], "lg");
        assert_eq!(topic["style"]["x"], 420);
        assert_eq!(topic["style"]["y"], 200);
        // mm-1 was deleted, leaving only st-1 under tp-1
        assert_eq!(topic["children"].as_array().unwrap().len(), 1);
        assert_eq!(topic["children"][0]["id"], "st-1");
    }
}
