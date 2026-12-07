#![windows_subsystem = "windows"]

mod engine_job;
mod mcp;

use base64::Engine as _;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::{io::OwnedHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{ipc::Channel, AppHandle, Manager, State};

struct Engine {
    child: Child,
    output: BufReader<ChildStdout>,
}

impl Engine {
    fn start(root: &Path) -> Result<(Self, OwnedHandle), String> {
        let python = root.join(".venv/Scripts/python.exe");
        if !python.is_file() {
            return Err("找不到 Python 环境，请先运行 src\\setup.cmd。".into());
        }
        let mut child = Command::new(python)
            .args(["-X", "utf8"])
            .arg(root.join("src/engine.py"))
            .arg("serve")
            .current_dir(root)
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动本地推理：{e}"))?;
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut hello = String::new();
        output.read_line(&mut hello).map_err(|e| e.to_string())?;
        let pid = serde_json::from_str::<Value>(&hello).ok()
            .and_then(|hello| hello["pid"].as_u64())
            .and_then(|pid| u32::try_from(pid).ok())
            .ok_or("本地推理进程未能启动。")?;
        let job = engine_job::for_worker(pid).map_err(|e| format!("无法管理本地推理进程：{e}"))?;
        Ok((Self { child, output }, job))
    }

    fn request(&mut self, action: &str, data: Value, mut progress: impl FnMut(String)) -> Result<Value, String> {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(input, "{}", json!({ "action": action, "data": data }))
            .and_then(|_| input.flush())
            .map_err(|e| format!("无法提交生成任务：{e}"))?;
        for line in self.output.by_ref().lines() {
            let reply: Value = serde_json::from_str(&line.map_err(|e| e.to_string())?)
                .map_err(|e| format!("无法读取推理结果：{e}"))?;
            if let Some(message) = reply["progress"].as_str() {
                progress(message.to_owned());
            } else if reply.get("ok").is_some() {
                return Ok(reply);
            }
        }
        let _ = self.child.wait();
        Err("本地推理进程已退出，请重新生成。可用 CLI 查看详细错误。".into())
    }
}

struct Studio {
    root: PathBuf,
    engine: Mutex<Option<Engine>>,
    worker: Mutex<Worker>,
}

#[derive(Default)]
struct Worker {
    job: Option<OwnedHandle>,
    active: bool,
}

impl Studio {
    fn new(root: PathBuf) -> Self {
        Self { root, engine: Mutex::new(None), worker: Mutex::new(Worker::default()) }
    }

    fn release(&self) -> Result<(), String> {
        let mut engine = self.engine.try_lock().map_err(|_| "有生成任务正在运行。")?;
        self.worker.lock().map_err(|e| e.to_string())?.job.take();
        if let Some(mut engine) = engine.take() {
            let _ = engine.child.wait();
        }
        Ok(())
    }

    fn cancel(&self) -> Result<(), String> {
        let mut worker = self.worker.lock().map_err(|e| e.to_string())?;
        if worker.active {
            worker.job.take();
        }
        Ok(())
    }

    fn request(&self, action: &str, data: Value, mut progress: impl FnMut(String)) -> Result<Value, String> {
        let mut engine = self.engine.lock().map_err(|e| e.to_string())?;
        {
            let mut worker = self.worker.lock().map_err(|e| e.to_string())?;
            if worker.job.is_none() {
                let (new_engine, job) = Engine::start(&self.root)?;
                *engine = Some(new_engine);
                worker.job = Some(job);
            }
            worker.active = true;
        }
        progress("正在提交任务…".into());
        let reply = engine.as_mut().unwrap().request(action, data, progress);
        let mut worker = self.worker.lock().map_err(|e| e.to_string())?;
        worker.active = false;
        match reply {
            Ok(reply) if reply["ok"] == true => Ok(reply),
            Ok(reply) => Err(reply["error"].as_str().unwrap_or("生成失败。").into()),
            Err(error) => {
                worker.job.take();
                engine.take();
                Err(error)
            }
        }
    }
}

#[tauri::command]
async fn engine_status(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let studio = app.state::<Studio>();
        let Ok(mut engine) = studio.engine.try_lock() else { return Ok("busy".into()); };
        let result = if let Some(current) = engine.as_mut() {
            current.request("model_status", json!({}), |_| {})?
        } else {
            // A short probe observes the OS lock without starting a resident worker.
            let output = Command::new(studio.root.join(".venv/Scripts/python.exe"))
                .args(["-X", "utf8"])
                .arg(studio.root.join("src/engine.py"))
                .arg("model-status")
                .creation_flags(0x0800_0000)
                .output().map_err(|e| e.to_string())?;
            serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?
        };
        Ok(result["model"].as_str().unwrap_or("unknown").to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn release_engine(state: State<'_, Studio>) -> Result<(), String> {
    state.release()
}

#[tauri::command]
fn cancel_generation(state: State<'_, Studio>) -> Result<(), String> {
    state.cancel()
}

fn collection(root: &Path, kind: &str) -> Result<PathBuf, String> {
    match kind {
        "png" | "wav" => Ok(root.join("Library").join(kind)),
        _ => Err("未知成品类型。".into()),
    }
}

fn media_path(entry: &Path, kind: &str) -> PathBuf {
    entry.join(format!("result.{kind}"))
}

fn library_file(root: &Path, kind: &str, id: &str) -> Result<PathBuf, String> {
    let suffix = id.strip_prefix("item-").ok_or("成品编号无效。")?;
    if suffix.len() != 12 || !suffix.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err("成品编号无效。".into());
    }
    Ok(media_path(&collection(root, kind)?.join(id), kind))
}

fn new_entry(root: &Path, kind: &str) -> Result<tempfile::TempDir, String> {
    let folder = collection(root, kind)?;
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    tempfile::Builder::new().prefix("item-").rand_bytes(12).tempdir_in(folder).map_err(|e| e.to_string())
}

fn record_entry(entry: tempfile::TempDir, kind: &str, title: &str, mut result: Value) -> Result<Value, String> {
    let path = media_path(entry.path(), kind);
    let thumbnail = entry.path().join("thumb.png");
    persist_entry(entry, title, &mut result)?;
    if thumbnail.is_file() {
        result["thumbnail"] = json!(thumbnail);
    }
    result["path"] = json!(path);
    Ok(result)
}

fn allow_result(app: &AppHandle, item: &Value) -> Result<(), String> {
    let scope = app.asset_protocol_scope();
    for key in ["path", "thumbnail"] {
        if let Some(path) = item[key].as_str() {
            scope.allow_file(Path::new(path)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn persist_entry(entry: tempfile::TempDir, title: &str, result: &mut Value) -> Result<(), String> {
    result.as_object_mut().unwrap().remove("path");
    result["id"] = json!(entry.path().file_name().unwrap().to_string_lossy());
    result["title"] = json!(title.trim().chars().take(100).collect::<String>());
    result["created_at"] = json!(SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64);
    let metadata = serde_json::to_vec(&result).map_err(|e| e.to_string())?;
    fs::write(entry.path().join("result.json"), metadata).map_err(|e| e.to_string())?;
    let _ = entry.keep();
    Ok(())
}

#[tauri::command]
async fn list_results(app: AppHandle, kind: String) -> Result<Vec<Value>, String> {
    let studio = app.state::<Studio>();
    let results = read_results(&studio.root, &kind)?;
    for item in &results {
        allow_result(&app, item)?;
    }
    Ok(results)
}

fn delete_library_entry(root: &Path, kind: &str, id: &str) -> Result<(), String> {
    let file = library_file(root, kind, id)?;
    let entry = file.parent().unwrap();
    let target = entry.canonicalize().map_err(|e| format!("无法找到成品：{e}"))?;
    let expected = root.canonicalize().map_err(|e| e.to_string())?.join("Library").join(kind).join(id);
    if target != expected || !file.is_file() || !entry.join("result.json").is_file() {
        return Err("这不是工作台成品，无法删除。".into());
    }
    fs::remove_dir_all(target).map_err(|e| format!("无法删除成品：{e}"))
}

#[tauri::command]
fn delete_result(state: State<'_, Studio>, kind: String, id: String) -> Result<(), String> {
    delete_library_entry(&state.root, &kind, &id)
}

fn read_results(root: &Path, kind: &str) -> Result<Vec<Value>, String> {
    let folder = collection(root, kind)?;
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut results = Vec::new();
    for entry in entries.flatten() {
        let path = media_path(&entry.path(), kind);
        let Ok(data) = fs::read(entry.path().join("result.json")) else { continue };
        let Ok(mut result) = serde_json::from_slice::<Value>(&data) else { continue };
        if !result.is_object() || !path.is_file() {
            continue;
        }
        result.as_object_mut().unwrap().remove("thumbnail");
        let thumbnail = path.with_file_name("thumb.png");
        if thumbnail.is_file() {
            result["thumbnail"] = json!(thumbnail);
        }
        result["path"] = json!(path);
        results.push(result);
    }
    results.sort_unstable_by_key(|item| std::cmp::Reverse(item["created_at"].as_u64()));
    Ok(results)
}

#[tauri::command]
async fn generate(
    app: AppHandle,
    prompt: String,
    negative_prompt: String,
    duration: f64,
    steps: u32,
    seed: u32,
    progress: Channel<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let studio = app.state::<Studio>();
        let item = save_sound(&studio, json!({
            "prompt": prompt, "negative_prompt": negative_prompt, "duration": duration, "steps": steps, "seed": seed
        }), |stage| { let _ = progress.send(stage); })?;
        allow_result(&app, &item)?;
        Ok(item)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn save_sound(studio: &Studio, mut data: Value, progress: impl FnMut(String)) -> Result<Value, String> {
    let entry = new_entry(&studio.root, "wav")?;
    let title = data["prompt"].as_str().unwrap_or("音效").to_owned();
    data["out"] = json!(media_path(entry.path(), "wav"));
    let reply = studio.request("studio_generate", data, progress)?;
    let result = reply["results"].get(0).ok_or("模型未返回音效。")?;
    record_entry(entry, "wav", &title, result.clone())
}

#[tauri::command]
async fn generate_music(app: AppHandle, data: Value, progress: Channel<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let item = save_music(&app.state::<Studio>(), data, |stage| { let _ = progress.send(stage); })?;
        allow_result(&app, &item)?;
        Ok(item)
    }).await.map_err(|e| e.to_string())?
}

fn save_music(studio: &Studio, mut data: Value, progress: impl FnMut(String)) -> Result<Value, String> {
    let entry = new_entry(&studio.root, "wav")?;
    let title = data["prompt"].as_str().unwrap_or("背景音乐").to_owned();
    data["out"] = json!(media_path(entry.path(), "wav"));
    let reply = studio.request("music_generate", data, progress)?;
    record_entry(entry, "wav", &title, reply)
}

#[tauri::command]
async fn generate_image(app: AppHandle, data: Value, progress: Channel<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let studio = app.state::<Studio>();
        let item = save_image(&studio, data, false, |stage| { let _ = progress.send(stage); })?;
        allow_result(&app, &item)?;
        Ok(item)
    }).await.map_err(|e| e.to_string())?
}

fn save_image(studio: &Studio, mut data: Value, local_paths: bool, progress: impl FnMut(String)) -> Result<Value, String> {
        let entry = new_entry(&studio.root, "png")?;
        let path = media_path(entry.path(), "png");
        let (action, fallback_title) = match data["mode"].as_str() {
            Some("pixelate") => ("pixelate", "4× 像素化"),
            Some("upscale") => ("upscale", "Kandinsky 放大"),
            Some("edit") if data["regions"].as_array().is_some_and(|regions| !regions.is_empty()) => ("image_edit", "版式编辑"),
            Some("edit") => ("image_edit", "图像编辑"),
            _ => ("image_generate", "图像"),
        };
        let source_tool = matches!(action, "pixelate" | "upscale");
        let title = if source_tool { data["title"].as_str().unwrap_or(fallback_title) }
                    else { data["prompt"].as_str().filter(|text| !text.trim().is_empty()).unwrap_or(fallback_title) }.to_owned();
        let inputs = data.as_object_mut().ok_or("图像请求格式错误。")?;
        inputs.insert("out".into(), json!(path));
        if !local_paths {
            inputs.remove("source_path");
        }
        if source_tool {
            if let Some(id) = inputs.remove("sourceId").and_then(|value| value.as_str().map(str::to_owned)) {
                inputs.insert("source_path".into(), json!(library_file(&studio.root, "png", &id)?));
            }
        }
        if action == "image_edit" {
            let references = inputs.get_mut("references").and_then(Value::as_array_mut)
                .ok_or("请添加原图。")?;
            for reference in references {
                let source = reference.as_object_mut().ok_or("参考图格式无效。")?;
                if !local_paths {
                    source.remove("source_path");
                }
                if let Some(id) = source.remove("sourceId").and_then(|value| value.as_str().map(str::to_owned)) {
                    source.insert("source_path".into(), json!(library_file(&studio.root, "png", &id)?));
                }
            }
        }
        let reply = studio.request(action, data, progress)?;
        record_entry(entry, "png", &title, reply)
}

fn embedded_prompts(path: &Path) -> Option<Value> {
    let file = BufReader::new(fs::File::open(path).ok()?);
    let png = png::Decoder::new(file).read_info().ok()?;
    let prompt = png.info().uncompressed_latin1_text.iter().find(|chunk| chunk.keyword == "prompt")?;
    let graph: Value = serde_json::from_str(&prompt.text).ok()?;
    let sampler = graph.as_object()?.values().find(|node| node["class_type"] == "KSampler")?;
    let caption = |side: &str| {
        let id = sampler["inputs"][side][0].as_str()?;
        let node = &graph[id];
        match node["class_type"].as_str()? {
            "CLIPTextEncode" => node["inputs"]["text"].as_str(),
            "TextEncodeMOSSImageEdit" => node["inputs"]["prompt"].as_str(),
            _ => None,
        }
    };
    let positive = caption("positive")?;
    let layout = serde_json::from_str::<Value>(positive).ok();
    let layout_caption = layout.as_ref().and_then(|layout| layout["summary"]["caption"].as_str());
    let mode = if layout_caption.is_some() { "layout" } else { "text" };
    Some(json!({ "positive": layout_caption.unwrap_or(positive), "negative": caption("negative")?, "mode": mode }))
}

#[tauri::command]
fn image_prompts(state: State<'_, Studio>, id: String) -> Result<Value, String> {
    read_image_prompts(&state.root, &id)
}

fn read_image_prompts(root: &Path, id: &str) -> Result<Value, String> {
    let path = library_file(root, "png", id)?;
    let metadata = fs::read(path.with_extension("json")).map_err(|e| format!("无法读取成品：{e}"))?;
    let saved: Value = serde_json::from_slice(&metadata).map_err(|e| format!("无法读取成品：{e}"))?;
    if let Some(prompts) = saved.get("prompts") {
        let mut prompts = prompts.clone();
        prompts["recipe"] = saved.get("recipe").cloned().unwrap_or_else(|| json!({
            "width": saved["width"], "height": saved["height"], "seed": saved["seed"]
        }));
        if prompts["mode"].is_null() {
            prompts["mode"] = embedded_prompts(&path).map(|embedded| embedded["mode"].clone()).unwrap_or(json!("text"));
        } else if prompts["mode"] == "edit" && saved["model"] != "flux3" {
            prompts["mode"] = json!("text");
        }
        return Ok(prompts);
    }
    embedded_prompts(&path).ok_or_else(|| "这张图没有保存可复用的提示词。".into())
}

fn output_name(name: &str, extension: &str) -> Result<String, String> {
    let name = name.trim();
    let mut file = name.to_owned();
    if !file.to_ascii_lowercase().ends_with(extension) {
        file.push_str(extension);
    }
    let stem = &file[..file.len() - 4];
    let device = stem.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let port = device.strip_prefix("COM").or_else(|| device.strip_prefix("LPT"));
    if stem.is_empty()
        || stem.ends_with(['.', ' '])
        || stem.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        || matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || port.is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
    {
        return Err("请输入有效的 Windows 文件名，无需填写路径。".into());
    }
    Ok(file)
}

#[tauri::command]
fn export(state: State<'_, Studio>, kind: String, id: String, name: String, folder: Option<PathBuf>) -> Result<PathBuf, String> {
    let preview = library_file(&state.root, &kind, &id)?;
    let folder = folder.unwrap_or_else(|| state.root.join("Outputs"));
    if !folder.is_absolute() {
        return Err("请输入完整的文件夹路径。".into());
    }
    export_media(&preview, &folder, &name, &format!(".{kind}"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectAssetRequest {
    project: PathBuf,
    name: String,
    replace: bool,
    image: String,
    preset: String,
    source_id: String,
    axis: String,
    crop: Value,
    overlap: u32,
}

#[tauri::command]
async fn export_project_asset(req: ProjectAssetRequest) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || write_project_asset(req)).await.map_err(|e| e.to_string())?
}

fn write_project_asset(req: ProjectAssetRequest) -> Result<PathBuf, String> {
    if !req.project.is_absolute() || !req.project.join("editor/editor_manifest.json").is_file() {
        return Err("请选择包含编辑器清单的游戏项目文件夹。".into());
    }
    let file_name = output_name(&req.name, ".png")?;
    let stem = file_name[..file_name.len() - 4].to_lowercase();
    let id = format!("studio-{stem}");
    let anchor = match req.preset.as_str() {
        "background" => "center",
        "prop" => "bottom_center",
        _ => return Err("请选择项目素材用途。".into()),
    };
    let folder = req.project.join("assets/images/studio");
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let path = folder.join(&file_name);
    let sidecar = path.with_extension("asset.json");
    if path.exists() && (!req.replace || !sidecar.is_file()) {
        return Err("项目已有同名图片。可替换从工作室导入的同名素材，或填写新的文件名。".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(req.image).map_err(|e| e.to_string())?;
    let png = png::Decoder::new(io::Cursor::new(&bytes)).read_info().map_err(|e| e.to_string())?;
    let info = png.info();
    let previous: Value = match fs::read(&sidecar) {
        Ok(data) => serde_json::from_slice(&data).map_err(|e| e.to_string())?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error.to_string()),
    };
    let dims = json!([info.width, info.height]);
    let metadata = json!({
        "id": previous["id"].as_str().unwrap_or(&id),
        "name": previous["name"].as_str().unwrap_or(&file_name[..file_name.len() - 4]),
        "anchor": previous["anchor"].as_str().unwrap_or(anchor),
        "editorSize": previous.get("editorSize").unwrap_or(&dims),
        "imageSize": dims, "sourceId": req.source_id, "crop": req.crop, "loopAxis": req.axis,
        "overlap": if req.axis == "x" { req.overlap.min(info.width / 2) }
                   else if req.axis == "y" { req.overlap.min(info.height / 2) } else { 0 },
    });
    let mut image = tempfile::NamedTempFile::new_in(&folder).map_err(|e| e.to_string())?;
    image.write_all(&bytes).map_err(|e| e.to_string())?;
    let mut record = tempfile::NamedTempFile::new_in(&folder).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut record, &metadata).map_err(|e| e.to_string())?;
    record.persist(sidecar).map_err(|e| e.to_string())?;
    if req.replace && !previous.is_null() {
        image.persist(&path).map_err(|e| e.to_string())?;
    } else {
        image.persist_noclobber(&path).map_err(|e| e.to_string())?;
    }
    Ok(path)
}

#[tauri::command]
fn show_export(path: PathBuf) -> Result<(), String> {
    let folder = path.parent().filter(|p| path.is_file() && p.is_dir())
        .ok_or("导出的文件已移动或删除。")?;
    std::process::Command::new("explorer.exe").arg(folder).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

fn export_media(preview: &Path, folder: &Path, name: &str, extension: &str) -> Result<PathBuf, String> {
    let name = output_name(name, extension)?;
    fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let dest = folder.join(name);
    let mut source = fs::File::open(preview).map_err(|e| e.to_string())?;
    let mut target = OpenOptions::new().write(true).create_new(true).open(&dest).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            "已有同名文件，请换一个文件名。".into()
        } else {
            format!("无法导出：{e}")
        }
    })?;
    if let Err(error) = io::copy(&mut source, &mut target) {
        drop(target);
        let _ = fs::remove_file(&dest);
        return Err(format!("无法导出：{error}"));
    }
    Ok(dest)
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--mcp") {
        let exe = std::env::current_exe().expect("cannot locate Acme Studio executable");
        mcp::serve(Studio::new(exe.parent().unwrap().to_owned())).expect("MCP transport failed");
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let exe = std::env::current_exe()?;
            app.manage(Studio::new(exe.parent().unwrap().to_owned()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![generate, generate_music, export, export_project_asset, show_export, generate_image, cancel_generation, release_engine, engine_status, list_results, delete_result, image_prompts])
        .build(tauri::generate_context!())
        .expect("无法打开 BIRD Audio")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Ok(mut worker) = app.state::<Studio>().worker.lock() {
                    worker.job.take();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{delete_library_entry, embedded_prompts, export_media, fs, json, library_file, media_path, new_entry, output_name, persist_entry, read_results};

    #[test]
    fn validates_export_names() {
        assert_eq!(output_name(" 脚步 ", ".wav").unwrap(), "脚步.wav");
        assert_eq!(output_name("hit.WAV", ".wav").unwrap(), "hit.WAV");
        for name in ["", ".wav", "../hit", "C:hit", "NUL.wav", "LPT²", "hit .wav"] {
            assert!(output_name(name, ".wav").is_err(), "{name}");
        }
    }

    #[test]
    fn exports_preview_bytes_and_keeps_an_existing_file() {
        let temp = tempfile::tempdir().unwrap();
        let preview = temp.path().join("preview.wav");
        let folder = temp.path().join("Outputs");
        fs::write(&preview, b"RIFF sample").unwrap();
        let saved = export_media(&preview, &folder, "脚步", ".wav").unwrap();
        assert_eq!(saved, folder.join("脚步.wav"));
        fs::write(&preview, b"RIFF replacement").unwrap();
        assert!(export_media(&preview, &folder, "脚步.wav", ".wav").is_err());
        assert_eq!(fs::read(saved).unwrap(), b"RIFF sample");
    }

    #[test]
    fn restores_two_library_items_and_exports_the_selected_one() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut ids = Vec::new();
        for title in ["原图", "像素图"] {
            let entry = new_entry(root, "png").unwrap();
            fs::write(media_path(entry.path(), "png"), title).unwrap();
            let mut item = json!({"width": 256, "height": 256, "prompts": {"positive": "原始提示词", "negative": ""}});
            persist_entry(entry, title, &mut item).unwrap();
            ids.push(item["id"].as_str().unwrap().to_owned());
        }
        let saved = read_results(root, "png").unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0]["prompts"], json!({"positive": "原始提示词", "negative": ""}));
        assert_ne!(ids[0], ids[1]);
        assert!(read_results(root, "wav").unwrap().is_empty());
        assert!(library_file(root, "png", "../result.png").is_err());
        let older = library_file(root, "png", &ids[0]).unwrap();
        let target = export_media(&older, &root.join("Outputs"), "原图", ".png").unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), "原图");
        assert!(delete_library_entry(root, "png", "../Outputs").is_err());
        assert!(delete_library_entry(root, "wav", &ids[0]).is_err());
        delete_library_entry(root, "png", &ids[0]).unwrap();
        assert!(!older.parent().unwrap().exists());
        let remaining = read_results(root, "png").unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["id"].as_str(), Some(ids[1].as_str()));
        assert_eq!(fs::read_to_string(root.join("Outputs/原图.png")).unwrap(), "原图");
    }

    #[test]
    fn recovers_prompts_from_a_legacy_layout_png() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("result.png");
        let graph = json!({
            "1": {"class_type": "CLIPTextEncode", "inputs": {"text": r#"{"summary":{"caption":"Layout caption"},"items":[]}"#}},
            "2": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
            "3": {"class_type": "KSampler", "inputs": {"positive": ["1", 0], "negative": ["2", 0]}}
        });
        let mut encoder = png::Encoder::new(fs::File::create(&path).unwrap(), 1, 1);
        encoder.set_color(png::ColorType::Rgb);
        encoder.add_text_chunk("prompt".into(), graph.to_string()).unwrap();
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[0; 3]).unwrap();
        writer.finish().unwrap();
        assert_eq!(embedded_prompts(&path), Some(json!({"positive": "Layout caption", "negative": "", "mode": "layout"})));
    }
}
