//! MarkIts owns capture and editing. Studio stores private resources and public derivatives.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{fs, path::Path};

fn markits_command()->Result<std::process::Command,String>{
    let mut command=std::process::Command::new(std::env::current_exe().map_err(|e|e.to_string())?);
    // Independent apps must not share Studio's WebView2 profile or test debugger.
    command.env_remove("WEBVIEW2_USER_DATA_FOLDER").env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
    Ok(command)
}

#[tauri::command]
pub fn get_markits_capture_shortcut() -> String { markits_desktop_lib::saved_capture_shortcut() }

#[tauri::command]
pub fn set_markits_capture_shortcut(shortcut: String) -> Result<(), String> {
    markits_desktop_lib::save_capture_shortcut(&shortcut)
}

struct ImageEdit {
    _temporary: tempfile::TempDir,
    input: std::path::PathBuf,
    output: std::path::PathBuf,
    completion: std::path::PathBuf,
    resource_id: Option<String>,
}

fn merge_restore_result<T>(result: Result<T, String>, restored: Result<(), String>) -> Result<T, String> {
    match (result, restored) {
        (Err(error), Err(restore_error)) => Err(format!(
            "{error}\nMunin Manual Studioの再表示にも失敗しました: {restore_error}"
        )),
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
        (Ok(value), Ok(())) => Ok(value),
    }
}

#[tauri::command]
pub async fn capture_markits_image(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::HiddenStudioWindows>,
    root: String,
    include_cursor: Option<bool>,
    shortcut: Option<String>,
) -> Result<Option<manual_core::capture_resources::Resource>, String> {
    if RESOURCE_OPERATION.swap(true,std::sync::atomic::Ordering::SeqCst){return Err("撮影処理が実行中です。".into());}
    let guard=ResourceOperation;
    if let Err(error) = crate::hide_studio_windows(&app, &state) {
        let _ = crate::restore_studio_windows(&app, &state);
        return Err(error);
    }
    let result=tauri::async_runtime::spawn_blocking(move || {
        let _guard=guard;
        std::thread::sleep(std::time::Duration::from_millis(250));
        let temporary = tempfile::Builder::new().prefix("munin-markits-capture-").tempdir().map_err(|e| e.to_string())?;
        let output = temporary.path().join("capture.png");
        let completion = temporary.path().join("complete.done");
        let mut command = markits_command()?;
        let shortcut = shortcut.unwrap_or_else(markits_desktop_lib::saved_capture_shortcut);
        markits_desktop_lib::LaunchCaptureOptions::parse(&["--capture-shortcut".into(), shortcut.clone()])?;
        command.args(["--munin-markits", "--capture", "--capture-shortcut"]).arg(shortcut);
        command.arg(if include_cursor.unwrap_or(false) { "--include-cursor" } else { "--no-cursor" });
        let status = command.arg("--manual-studio-output")
            .arg(&output).arg("--manual-studio-completion").arg(&completion)
            .status().map_err(|e| format!("MarkItsを起動できません: {e}"))?;
        if !status.success() { return Err(format!("MarkItsが異常終了しました: {status}")); }
        if !completion.is_file() { return Ok(None); }
        let bytes = fs::read(&output).map_err(|e| format!("撮影結果を読めません: {e}"))?;
        markits_desktop_lib::metadata::load_image_with_metadata(&bytes).map_err(|e| e.to_string())?;
        manual_core::capture_resources::register(Path::new(&root), &bytes,"撮影画像").map(Some)
    }).await.map_err(|e| e.to_string()).and_then(|r|r);
    let restored = crate::restore_studio_windows(&app, &state);
    merge_restore_result(result, restored)
}

fn resolve_document_image(root: &Path, asset: &str, page: Option<&str>) -> Result<std::path::PathBuf, String> {
    if let Some(page) = page {
        manual_core::preview::resolve_asset_path(root, page, asset)
            .or_else(|_| manual_core::config::project_path(root, asset))
    } else { manual_core::config::project_path(root, asset) }
}

fn prepare_image_edit(root: &Path, asset: &str, page: Option<&str>) -> Result<ImageEdit, String> {
    let temporary = tempfile::Builder::new().prefix("munin-markits-edit-").tempdir().map_err(|e| e.to_string())?;
    if let Some(rest) = asset.strip_prefix("data:image/") {
        let (header, encoded) = rest.split_once(',').ok_or("Base64画像の形式が不正です。")?;
        if !header.to_ascii_lowercase().ends_with(";base64") {
            return Err("Base64形式の画像のみ編集できます。".into());
        }
        let clean: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = STANDARD.decode(&clean).map_err(|e| format!("Base64画像を読み込めません: {e}"))?;
        if bytes.len() > 32_000_000 {
            return Err("画像が大きすぎます。".into());
        }
        let decoded = image::load_from_memory(&bytes).map_err(|e| format!("画像を読めません: {e}"))?;
        let input = temporary.path().join("input.png");
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            fs::write(&input, &bytes).map_err(|e| format!("一時画像を作成できません: {e}"))?;
        } else {
            decoded.save_with_format(&input, image::ImageFormat::Png).map_err(|e| format!("一時画像を作成できません: {e}"))?;
        }
        let resource_id = manual_core::capture_resources::registered_id(root, &bytes)?;
        return Ok(ImageEdit {
            output: temporary.path().join("edited.png"),
            completion: temporary.path().join("complete.done"),
            input,
            resource_id,
            _temporary: temporary,
        });
    }
    let input = resolve_document_image(root, asset, page)?;
    let canonical_root=root.canonicalize().map_err(|e|e.to_string())?;
    let relative=input.strip_prefix(&canonical_root).map_err(|e|e.to_string())?.to_string_lossy().replace('\\',"/");
    let resource_id=manual_core::capture_resources::registered_id(root,&fs::read(&input).map_err(|e|e.to_string())?)?;
    let input=manual_core::capture_resources::editing_source(root,&relative)?.unwrap_or(input);
    let bytes = fs::read(&input).map_err(|e| format!("編集する画像を読めません: {e}"))?;
    image::load_from_memory(&bytes).map_err(|e| format!("画像を読めません: {e}"))?;
    Ok(ImageEdit {
        output: temporary.path().join("edited.png"),
        completion: temporary.path().join("complete.done"),
        input, resource_id, _temporary: temporary,
    })
}

#[tauri::command]
pub async fn edit_markits_image(root: String, asset: String, page: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&root);
        let edit = prepare_image_edit(root, &asset, page.as_deref())?;
        let status = markits_command()?
            .arg("--munin-markits")
            .arg("--manual-studio-input").arg(&edit.input)
            .arg("--manual-studio-output").arg(&edit.output)
            .arg("--manual-studio-completion").arg(&edit.completion)
            .status().map_err(|e| format!("MarkItsを起動できません: {e}"))?;
        if !status.success() { return Err(format!("MarkItsが異常終了しました: {status}")); }
        if !edit.completion.is_file() { return Ok(None); }
        let bytes = fs::read(&edit.output).map_err(|e| format!("編集結果を読めません: {e}"))?;
        markits_desktop_lib::metadata::load_image_with_metadata(&bytes).map_err(|e| e.to_string())?;
        let resource=match &edit.resource_id {
            Some(id)=>manual_core::capture_resources::load(root,id)?,
            None=>manual_core::capture_resources::register(root,&bytes,"編集画像")?,
        };
        manual_core::capture_resources::generate(root,&resource.id,None,Some(&bytes)).map(|d|Some(d.path))
    }).await.map_err(|e| e.to_string())?
}

static RESOURCE_OPERATION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
struct ResourceOperation;
impl Drop for ResourceOperation {fn drop(&mut self){RESOURCE_OPERATION.store(false,std::sync::atomic::Ordering::SeqCst);}}

/// Rebuild an independently editable derivative on the freshly captured source.
fn recompose_variant(old:&[u8],fresh:&[u8])->Result<Vec<u8>,String> {
    use markits_desktop_lib::{metadata,commands};
    let state=metadata::load_image_with_metadata(old).map_err(|e|e.to_string())?;
    let base=metadata::load_image_with_metadata(fresh).map_err(|e|e.to_string())?;
    let base_url=base.base_image_data_url.as_ref().unwrap_or(&base.image_data_url);
    let raw=STANDARD.decode(base_url.split_once(',').ok_or("原本を読めません。")?.1).map_err(|e|e.to_string())?;
    let full=image::load_from_memory(&raw).map_err(|e|e.to_string())?;
    let background=if let Some(crop)=&state.crop_info {
        let x=crop.offset_x as u32;let y=crop.offset_y as u32;
        if x.checked_add(state.width).is_none_or(|end|end>full.width())||y.checked_add(state.height).is_none_or(|end|end>full.height()) {return Err("新しい撮影画像にクロップ範囲が収まりません。".into());}
        let mut output=std::io::Cursor::new(vec![]);
        full.crop_imm(x,y,state.width,state.height).write_to(&mut output,image::ImageFormat::Png).map_err(|e|e.to_string())?;
        markits_desktop_lib::playback::copy_metadata(&output.into_inner(),&raw).map_err(|e|e.to_string())?
    }else{raw};
    let scene=state.annotations_json.unwrap_or_else(||format!(r#"{{"canvas":{{"width":{},"height":{}}},"annotations":[]}}"#,full.width(),full.height()));
    let temp=tempfile::tempdir().map_err(|e|e.to_string())?;let output=temp.path().join("variant.png");
    let previous_render=image::load_from_memory(old).map_err(|e|e.to_string())?;
    commands::cmd_compose_and_save(format!("data:image/png;base64,{}",STANDARD.encode(background)),scene,output.to_string_lossy().into(),base.ui_elements,Some(previous_render.width()),Some(previous_render.height()),false,Some(base_url.clone()),state.crop_info,Some(commands::EditingMetadata{base_ui_elements:base.base_ui_elements} ))?;
    fs::read(output).map_err(|e|e.to_string())
}

fn apply_recapture(root:&Path,id:&str,expected:&str,fresh:&[u8],force:bool)->Result<manual_core::capture_resources::Resource,String> {
    let r=manual_core::capture_resources::load(root,id)?;
    let previous=fs::read(manual_core::capture_resources::source(root,id)?).map_err(|e|e.to_string())?;
    let old=markits_desktop_lib::metadata::load_image_with_metadata(&previous).map_err(|e|e.to_string())?;
    let new=markits_desktop_lib::metadata::load_image_with_metadata(fresh).map_err(|e|e.to_string())?;
    let size=|v:&markits_desktop_lib::metadata::LoadedImageResult|(v.base_width.unwrap_or(v.width),v.base_height.unwrap_or(v.height));
    // Derivatives store pixel coordinates. Recomposition checks that each crop
    // fits the new source and preserves its annotation scene and output size.
    let review=!force && size(&old)!=size(&new) && r.derived.iter().any(|d|!d.protected);
    let variants=if review {vec![]} else {r.derived.iter().filter(|d|!d.protected).map(|d|{
        let old=fs::read(manual_core::config::project_path(root,&d.editing)?).map_err(|e|e.to_string())?;
        Ok((d.id.clone(),recompose_variant(&old,fresh)?))
    }).collect::<Result<Vec<_>,String>>()?};
    manual_core::capture_resources::update(root,id,expected,fresh,variants,review)
}

#[tauri::command]
pub async fn recapture_capture_resource(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::HiddenStudioWindows>,
    root: String,
    id: Option<String>,
    asset: Option<String>,
    page: Option<String>,
) -> Result<Option<manual_core::capture_resources::Resource>, String> {
    if RESOURCE_OPERATION.swap(true,std::sync::atomic::Ordering::SeqCst){return Err("撮影処理が実行中です。".into());}
    let guard=ResourceOperation;
    if let Err(error) = crate::hide_studio_windows(&app, &state) {
        let _ = crate::restore_studio_windows(&app, &state);
        return Err(error);
    }
    let result=tauri::async_runtime::spawn_blocking(move||{
        let _guard=guard;
        std::thread::sleep(std::time::Duration::from_millis(250));
        let root=Path::new(&root);
        let id=match (id,asset) {
            (Some(id),None)=>id,
            (None,Some(asset))=>{
                let path=resolve_document_image(root,&asset,page.as_deref())?;
                let bytes=fs::read(path).map_err(|e| format!("再撮影する画像を読めません: {e}"))?;
                manual_core::capture_resources::registered_id(root,&bytes)?
                    .ok_or("この画像は撮影リソースに関連付けられていないため、再撮影できません。")?
            }
            _=>return Err("再撮影する画像を一つ指定してください。".into()),
        };
        let r=manual_core::capture_resources::load(root,&id)?;
        let input=manual_core::capture_resources::source(root,&id)?;
        let mut command=markits_command()?;
        command.arg("--munin-markits");
        if !r.recorded {
            use markits_desktop_lib::playback;
            let source = fs::read(&input).map_err(|e| e.to_string())?;
            let target = manual_core::capture_resources::window_recapture_target(&source)
                .ok_or("このリソースには操作記録や撮影先ウィンドウの情報がありません。")?;
            if let Some(window) = playback::resolve_window(target.window_id.as_deref(), target.pid, target.name.as_deref())? {
                let fresh = playback::snapshot(&window.id)?;
                return apply_recapture(root, &id, &r.revision, &fresh, false).map(Some);
            }
            command.arg("--manual-studio-recapture-window").arg(serde_json::to_string(&target).map_err(|e| e.to_string())?);
        }
        let temp=tempfile::tempdir().map_err(|e|e.to_string())?;let output=temp.path().join("recapture.png");let complete=temp.path().join("complete.done");
        let status=command
            .arg("--manual-studio-recapture").arg("--manual-studio-input").arg(input).arg("--manual-studio-output").arg(&output).arg("--manual-studio-completion").arg(&complete).status().map_err(|e|e.to_string())?;
        if !status.success(){return Err(format!("MarkItsが異常終了しました: {status}"));}
        let completion = match fs::read_to_string(&complete) {
            Ok(completion) => completion,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        if let Some(error) = completion.strip_prefix("error:") { return Err(error.into()); }
        if completion != "saved" { return Err("再撮影の完了通知が不正です。".into()); }
        let fresh=fs::read(output).map_err(|e|e.to_string())?;
        apply_recapture(root,&id,&r.revision,&fresh,false).map(Some)
    }).await.map_err(|e|e.to_string()).and_then(|r|r);
    let restored = crate::restore_studio_windows(&app, &state);
    merge_restore_result(result, restored)
}

#[tauri::command]
pub async fn adopt_capture_resource(root:String,id:String)->Result<manual_core::capture_resources::Resource,String> {
    tauri::async_runtime::spawn_blocking(move||{
        let root=Path::new(&root);let r=manual_core::capture_resources::load(root,&id)?;
        let pending=r.pending.as_ref().ok_or("比較する候補がありません。")?;
        let path=manual_core::config::project_path(root,&format!(".munin/capture-resources/{id}/revisions/{pending}.png"))?;
        apply_recapture(root,&id,&r.revision,&fs::read(path).map_err(|e|e.to_string())?,true)
    }).await.map_err(|e|e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn background_png_without_uimap_opens_from_capture_resources() {
        let root = tempfile::tempdir().unwrap();
        let png = root.path().join("background.png");
        image::DynamicImage::new_rgba8(32, 24).save(&png).unwrap();
        let bytes = fs::read(png).unwrap();
        let resource = manual_core::capture_resources::register(root.path(), &bytes, "Background").unwrap();
        let derived = manual_core::capture_resources::generate(root.path(), &resource.id, None, None).unwrap();
        let edit = prepare_image_edit(root.path(), &derived.path, None).unwrap();
        assert_eq!(edit.resource_id.as_deref(), Some(resource.id.as_str()));
        let input = fs::read(&edit.input).unwrap();
        assert_eq!(input, bytes);
        let loaded = markits_desktop_lib::metadata::load_image_with_metadata(&input).unwrap();
        assert_eq!((loaded.width, loaded.height), (32, 24));
        assert!(loaded.ui_elements.is_none());
    }
    #[test]
    fn document_resource_id_restores_private_editing_state_and_survives_reopening() {
        use manual_core::capture_resources as resources;
        let root=tempfile::tempdir().unwrap();
        let mut png=std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(80,60).write_to(&mut png,image::ImageFormat::Png).unwrap();
        let original=markits::raster::embed_png_text_chunk(png.get_ref(),"markits:annotations",r#"{"canvas":{"width":80,"height":60},"annotations":[]}"#).unwrap();
        let original=markits::raster::embed_png_text_chunk(&original,"markits:operations","private operation history").unwrap();
        let r=resources::register(root.path(),&original,"capture").unwrap();
        let d=resources::generate(root.path(),&r.id,None,None).unwrap();
        let public=fs::read(manual_core::config::project_path(root.path(),&d.path).unwrap()).unwrap();
        assert!(!resources::has_private_metadata(&public));
        let edit=prepare_image_edit(root.path(),&d.path,None).unwrap();
        assert_eq!(edit.resource_id.as_deref(),Some(r.id.as_str()));
        assert_eq!(fs::read(&edit.input).unwrap(),original);
        let changed=markits::raster::embed_png_text_chunk(&original,"markits:annotations",r#"{"canvas":{"width":80,"height":60},"annotations":[{"type":"rect","target":[5,5,20,20]}]}"#).unwrap();
        let variant=resources::generate(root.path(),edit.resource_id.as_deref().unwrap(),None,Some(&changed)).unwrap();
        let reopened=prepare_image_edit(root.path(),&variant.path,None).unwrap();
        assert_eq!(reopened.resource_id,edit.resource_id);
        assert_eq!(fs::read(&reopened.input).unwrap(),changed);
        assert_eq!(resources::catalog(root.path()).unwrap().len(),1,"Editing retains the original resource identity");
        fs::create_dir_all(root.path().join("docs")).unwrap();
        let mut resized=std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(40,30).write_to(&mut resized,image::ImageFormat::Png).unwrap();
        let id_only=resources::document_png(resized.get_ref(),Some(&r.id)).unwrap();
        fs::write(root.path().join("docs/copied.png"),&id_only).unwrap();
        let copied=prepare_image_edit(root.path(),"copied.png",Some("index.md")).unwrap();
        assert_eq!(copied.resource_id.as_deref(),Some(r.id.as_str()));
        assert_eq!(fs::read(copied.input).unwrap(),original);
    }
    #[test]
    fn child_markits_does_not_inherit_studio_webview_profile(){
        let command=markits_command().unwrap();
        for key in ["WEBVIEW2_USER_DATA_FOLDER","WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] {
            assert!(command.get_envs().any(|(name,value)|name==key&&value.is_none()));
        }
    }
    #[test]
    fn selected_document_image_is_opened_without_copying_it_into_the_project() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("docs/assets")).unwrap();
        let input = root.path().join("docs/assets/selected.png");
        image::DynamicImage::new_rgba8(80, 60).save(&input).unwrap();
        let before = fs::read(&input).unwrap();
        let edit = prepare_image_edit(root.path(), "assets/selected.png", Some("index.md")).unwrap();
        assert_eq!(edit.input.canonicalize().unwrap(), input.canonicalize().unwrap());
        assert!(!edit.output.starts_with(root.path()));
        assert_eq!(walkdir_count(root.path()), 1);
        assert_eq!(fs::read(&input).unwrap(), before);
        let temporary = edit.output.parent().unwrap().to_path_buf();
        drop(edit);
        assert!(!temporary.exists());
        assert!(prepare_image_edit(root.path(), "../outside.png", None).is_err());
    }
    #[test]
    fn base64_data_url_image_prepares_temporary_markits_input() {
        let root = tempfile::tempdir().unwrap();
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(24, 18).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(png.get_ref()));
        let edit = prepare_image_edit(root.path(), &data_url, Some("index.md")).unwrap();
        assert!(edit.resource_id.is_none());
        assert_eq!(fs::read(&edit.input).unwrap(), *png.get_ref());
        assert!(!edit.input.starts_with(root.path()));

        let mut jpeg = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(16, 12).write_to(&mut jpeg, image::ImageFormat::Jpeg).unwrap();
        let jpeg_url = format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg.get_ref()));
        let jpeg_edit = prepare_image_edit(root.path(), &jpeg_url, Some("index.md")).unwrap();
        let converted = fs::read(&jpeg_edit.input).unwrap();
        assert!(converted.starts_with(b"\x89PNG\r\n\x1a\n"));
        let decoded = image::load_from_memory(&converted).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (16, 12));

        assert!(prepare_image_edit(root.path(), "data:image/png,not-base64", None).is_err());
    }
    fn walkdir_count(path: &Path) -> usize {
        fs::read_dir(path).unwrap().map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() { walkdir_count(&path) } else { 1 }
        }).sum()
    }

    #[test]
    fn recapture_preserves_each_crop_scene_output_size_and_editable_base() {
        use markits_desktop_lib::{commands,metadata};
        let temp=tempfile::tempdir().unwrap();
        let encode=|value:u8|{let image=image::RgbaImage::from_pixel(160,120,image::Rgba([value,20,30,255]));let mut c=std::io::Cursor::new(vec![]);image.write_to(&mut c,image::ImageFormat::Png).unwrap();c.into_inner()};
        let previous=encode(80);let fresh=encode(160);
        let data=|bytes:&[u8]|format!("data:image/png;base64,{}",STANDARD.encode(bytes));
        let scene=r#"{"canvas":{"width":80,"height":60},"annotations":[{"type":"rect","target":[5,5,25,20],"style":"primary"}]}"#;
        let cropped=image::load_from_memory(&previous).unwrap().crop_imm(20,10,80,60);let mut c=std::io::Cursor::new(vec![]);cropped.write_to(&mut c,image::ImageFormat::Png).unwrap();
        let file=temp.path().join("old.png");
        commands::cmd_compose_and_save(data(c.get_ref()),scene.into(),file.to_string_lossy().into(),None,Some(40),Some(30),false,Some(data(&previous)),Some(metadata::CropInfo{is_auto_cropped:false,offset_x:20.0,offset_y:10.0,base_width:160,base_height:120}),Some(commands::EditingMetadata{base_ui_elements:None})).unwrap();
        let old=fs::read(&file).unwrap();let result=recompose_variant(&old,&fresh).unwrap();
        assert_eq!((image::load_from_memory(&result).unwrap().width(),image::load_from_memory(&result).unwrap().height()),(40,30));
        let loaded=metadata::load_image_with_metadata(&result).unwrap();assert_eq!(loaded.annotations_json.as_deref(),Some(scene));assert_eq!((loaded.base_width,loaded.base_height),(Some(160),Some(120)));assert_eq!(loaded.crop_info.unwrap().offset_x,20.0);
        assert_ne!(image::load_from_memory(&result).unwrap().to_rgba8(),image::load_from_memory(&old).unwrap().to_rgba8());
        assert_eq!(fs::read(file).unwrap(),old);
    }

    #[test]
    fn recapture_updates_compatible_images_and_holds_changed_dimensions_for_review(){
        use manual_core::capture_resources as resources;
        let root=tempfile::tempdir().unwrap();let encode=|width,value|{let image=image::RgbaImage::from_pixel(width,60,image::Rgba([value,20,30,255]));let mut c=std::io::Cursor::new(vec![]);image.write_to(&mut c,image::ImageFormat::Png).unwrap();c.into_inner()};
        let with_ui=|png:&[u8],name:&str|{
            let elements=[markits::ui_elements::DetectedUiElement {
                role:"button".into(),name:Some(name.into()),window_id:None,pid:None,x:1.0,y:2.0,width:30.0,height:15.0,
            }];
            markits::metadata::embed_ui_elements(png,&elements).unwrap()
        };
        let original=with_ui(&encode(80,20),"23:28");let r=resources::register(root.path(),&original,"").unwrap();let d=resources::generate(root.path(),&r.id,None,None).unwrap();
        let fresh=with_ui(&encode(80,40),"27:54");
        let updated=apply_recapture(root.path(),&r.id,&r.revision,&fresh,false).unwrap();assert!(updated.pending.is_none());
        assert_ne!(updated.revision,r.revision);
        let path=manual_core::config::project_path(root.path(),&d.path).unwrap();let bytes=fs::read(&path).unwrap();assert_eq!(resources::resource_id(&bytes).as_deref(),Some(r.id.as_str()));
        let pending=apply_recapture(root.path(),&r.id,&updated.revision,&encode(100,60),false).unwrap();assert!(pending.pending.is_some());assert_eq!(fs::read(path).unwrap(),bytes);
        assert!(apply_recapture(root.path(),&r.id,"stale",&encode(80,70),false).is_err());
    }
}
