use super::{delete_library_entry, export_media, library_file, read_image_prompts, read_results,
    save_image, save_music, save_sound, Studio};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    thread,
};

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args[key].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| format!("Missing {key}."))
}

fn number(args: &Value, key: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
    if args[key].is_null() {
        return Ok(default);
    }
    args[key].as_u64().filter(|n| (min..=max).contains(n))
        .ok_or_else(|| format!("{key} must be an integer between {min} and {max}."))
}

fn local_source(studio: &Studio, args: &Value, kind: &str) -> Result<PathBuf, String> {
    if let Some(id) = args["id"].as_str() {
        return library_file(&studio.root, kind, id);
    }
    let path = Path::new(text(args, "path")?);
    if !path.is_absolute() || !path.is_file() {
        return Err("Supply the absolute path of an existing local file.".into());
    }
    Ok(path.to_owned())
}

fn image_arguments(args: &mut Value, default_mode: &str) -> Result<(), String> {
    text(args, "prompt")?;
    if args["mode"].is_null() {
        args["mode"] = json!(default_mode);
    }
    if !matches!(args["mode"].as_str(), Some("text" | "layout")) {
        return Err("mode must be text or layout.".into());
    }
    if args["width"].is_null() && !args["height"].is_null() {
        args["width"] = json!(1024);
    }
    if args["height"].is_null() && !args["width"].is_null() {
        args["height"] = json!(1024);
    }
    Ok(())
}

fn batch(mut args: Value, cancelled: &AtomicBool, mut generate: impl FnMut(Value) -> Result<Value, String>) -> Result<Value, String> {
    let count = number(&args, "count", 1, 1, 16)?;
    let seed = number(&args, "seed", 0, 0, u32::MAX.into())? as u32;
    args.as_object_mut().unwrap().remove("count");
    let mut items = Vec::new();
    for index in 0..count {
        if cancelled.load(Ordering::Relaxed) {
            return Ok(json!({ "items": items, "requested": count, "error": "Cancelled." }));
        }
        args["seed"] = json!(seed.wrapping_add(index as u32));
        match generate(args.clone()) {
            Ok(item) => items.push(item),
            Err(error) if items.is_empty() => return Err(error),
            Err(error) => return Ok(json!({ "items": items, "requested": count, "error": error })),
        }
    }
    Ok(json!({ "items": items, "requested": count }))
}

fn call(studio: &Studio, tool: &str, mut args: Value, cancelled: &AtomicBool, mut progress: impl FnMut(String)) -> Result<(Value, Option<String>), String> {
    if !args.is_object() {
        return Err("Tool arguments must be an object.".into());
    }
    let root = &studio.root;
    let mut image = None;
    let result = match tool {
        "generate_sound" => {
            text(&args, "prompt")?;
            batch(args, cancelled, |data| save_sound(studio, data, &mut progress))?
        }
        "generate_music" => {
            text(&args, "prompt")?;
            batch(args, cancelled, |data| save_music(studio, data, &mut progress))?
        }
        "edit_image" => {
            if !args["regions"].as_array().is_some_and(|regions| !regions.is_empty()) {
                text(&args, "prompt")?;
            }
            let sources = args["references"].as_array().ok_or("Supply an array of reference images.")?;
            let references = sources.iter().map(|source| {
                local_source(studio, source, "png").map(|path| json!({ "source_path": path }))
            }).collect::<Result<Vec<_>, _>>()?;
            args["references"] = json!(references);
            args["mode"] = json!("edit");
            batch(args, cancelled, |data| save_image(studio, data, true, &mut progress))?
        }
        "generate_image" => {
            image_arguments(&mut args, "text")?;
            batch(args, cancelled, |data| save_image(studio, data, false, &mut progress))?
        }
        "preview_layout" => {
            let path = local_source(studio, &args, "png")?;
            if let Some(generation) = args.get_mut("generation") {
                image_arguments(generation, "layout")?;
                if generation["mode"] != "layout" {
                    return Err("A layout preview requires mode: layout.".into());
                }
            }
            args["path"] = json!(path);
            let mut preview = studio.request("preview_layout", args, progress)?;
            let encoded = preview.as_object_mut().and_then(|value| value.remove("png_base64"))
                .ok_or("Missing layout preview image.")?;
            image = Some(serde_json::from_value(encoded).map_err(|e| e.to_string())?);
            preview
        }
        "pixelate_image" => {
            let source = local_source(studio, &args, "png")?;
            let title = format!("4× · {}", source.file_name().unwrap_or_default().to_string_lossy());
            save_image(studio, json!({ "mode": "pixelate", "source_path": source, "title": title,
                "clarity": args["clarity"].as_bool().unwrap_or(true),
                "restore_size": args["restore_size"].as_bool().unwrap_or(true) }), true, progress)?
        }
        "upscale_image" => {
            let source = local_source(studio, &args, "png")?;
            let scale = number(&args, "scale", 4, 2, 4)?;
            let title = format!("{scale}× 放大 · {}", source.file_name().unwrap_or_default().to_string_lossy());
            save_image(studio, json!({ "mode": "upscale", "source_path": source, "title": title,
                "scale": scale, "creativity": number(&args, "creativity", 4, 0, 8)?,
                "remove_background": args["remove_background"].as_bool().unwrap_or(false),
                "tolerance": number(&args, "tolerance", 24, 0, 100)? }), true, progress)?
        }
        "list_assets" => {
            let kind = text(&args, "kind")?;
            let limit = number(&args, "limit", 20, 1, 100)? as usize;
            let offset = number(&args, "offset", 0, 0, u32::MAX.into())? as usize;
            let items = read_results(root, kind)?;
            let total = items.len();
            json!({ "items": items.into_iter().skip(offset).take(limit).collect::<Vec<_>>(), "total": total })
        }
        "inspect_asset" => {
            let kind = text(&args, "kind")?;
            let id = text(&args, "id")?;
            let path = library_file(root, kind, id)?;
            let mut item = read_results(root, kind)?.into_iter().find(|row| row["id"] == id).ok_or("Asset not found.")?;
            if kind == "png" {
                let preview = if fs::metadata(&path).map_err(|e| e.to_string())?.len() <= 8 * 1024 * 1024 {
                    path
                } else {
                    PathBuf::from(item["thumbnail"].as_str().ok_or("This image has no small preview.")?)
                };
                image = Some(STANDARD.encode(fs::read(preview).map_err(|e| e.to_string())?));
                if let Ok(prompts) = read_image_prompts(root, id) {
                    item["prompts"] = prompts;
                }
            }
            item
        }
        "check_audio" => {
            let path = local_source(studio, &args, "wav")?;
            args["path"] = json!(path);
            studio.request("check", args, progress)?
        }
        "export_asset" => {
            let kind = text(&args, "kind")?;
            let path = library_file(root, kind, text(&args, "id")?)?;
            json!({ "path": export_media(&path, &root.join("Outputs"), text(&args, "name")?, &format!(".{kind}"))? })
        }
        "delete_asset" => {
            if args["confirm"] != true {
                return Err("Set confirm to true to delete a library item.".into());
            }
            delete_library_entry(root, text(&args, "kind")?, text(&args, "id")?)?;
            json!({ "deleted": args["id"] })
        }
        "release_engine" => {
            studio.release()?;
            json!({ "released": true })
        }
        _ => return Err(format!("Unknown tool: {tool}")),
    };
    Ok((result, image))
}

fn send(message: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &message)?;
    out.write_all(b"\n")?;
    out.flush()
}

fn reply(id: Value, result: Value) -> io::Result<()> {
    send(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn error(id: Value, code: i32, message: &str) -> io::Result<()> {
    send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }))
}

fn tool_result(result: Result<(Value, Option<String>), String>) -> Value {
    match result {
        Ok((data, image)) => {
            let mut content = vec![json!({ "type":"text", "text": data.to_string() })];
            if let Some(data) = image {
                content.push(json!({ "type": "image", "mimeType": "image/png", "data": data }));
            }
            json!({ "content": content, "isError": data["error"].is_string() })
        }
        Err(message) => json!({ "content": [{ "type": "text", "text": message }], "isError": true }),
    }
}

pub(crate) fn serve(studio: Studio) -> io::Result<()> {
    let studio = Arc::new(studio);
    let mut tools: Vec<Value> = serde_json::from_str(include_str!("mcp-tools.json"))?;
    // Keep preview and generation on the same input schema.
    let mut generation = tools.iter().find(|tool| tool["name"] == "generate_image")
        .expect("generate_image schema").get("inputSchema").unwrap().clone();
    generation["required"] = json!(["prompt", "boxes"]);
    generation["properties"]["mode"] = json!({ "const":"layout", "default":"layout" });
    tools.iter_mut().find(|tool| tool["name"] == "preview_layout").expect("preview_layout schema")
        ["inputSchema"]["properties"]["generation"] = generation;
    let active = Arc::new(Mutex::new(None::<(Value, Arc<AtomicBool>)>));
    for line in io::stdin().lock().lines() {
        let line = line?;
        let request = match serde_json::from_str::<Value>(&line) {
            Ok(request) => request,
            Err(_) => {
                error(Value::Null, -32700, "Parse error")?;
                continue;
            }
        };
        let id = request.get("id").cloned();
        let params = &request["params"];
        if request["method"] == "notifications/cancelled" {
            if let Some((id, cancelled)) = active.lock().unwrap().as_ref() {
                if Some(id) == params.get("requestId") {
                    cancelled.store(true, Ordering::Relaxed);
                    let _ = studio.cancel();
                }
            }
            continue;
        }
        let Some(id) = id else { continue; };
        match request["method"].as_str() {
            Some("initialize") => {
                let protocol = params["protocolVersion"].as_str().unwrap_or_default();
                let protocol = match protocol {
                    "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25" => protocol,
                    _ => "2025-11-25",
                };
                reply(id, json!({ "protocolVersion": protocol, "capabilities": { "tools": {} },
                    "serverInfo": { "name": "acme-studio", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "Acme Studio produces local game assets. To recreate a reference with layout generation, use preview_layout to view the image when needed, then draft a prompt and tight boxes around the main visual anchors. Use preview_layout with generation to inspect the numbered overlay. Adjust and preview again if position, scale or cropping is wrong. Pass the returned generation object to generate_image. Use inspect_asset to compare the result with the reference. Generated assets appear in the desktop library. Release the MCP engine when switching to desktop generation." }))?;
            }
            Some("ping") => reply(id, json!({}))?,
            Some("tools/list") => reply(id, json!({ "tools": tools }))?,
            Some("tools/call") => {
                let Some(tool) = params["name"].as_str().map(str::to_owned) else {
                    error(id, -32602, "Tool name is required")?;
                    continue;
                };
                let mut running = active.lock().unwrap();
                if running.is_some() {
                    reply(id, tool_result(Err("A tool is already running. Wait or cancel it.".into())))?;
                    continue;
                }
                let cancelled = Arc::new(AtomicBool::new(false));
                *running = Some((id.clone(), Arc::clone(&cancelled)));
                drop(running);
                let active = Arc::clone(&active);
                let studio = Arc::clone(&studio);
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                let token = params["_meta"].get("progressToken").cloned();
                thread::spawn(move || {
                    let mut step = 0;
                    let result = call(&studio, &tool, args, &cancelled, |message| {
                        if cancelled.load(Ordering::Relaxed) {
                            let _ = studio.cancel();
                            return;
                        }
                        if let Some(token) = &token {
                            step += 1;
                            let _ = send(json!({ "jsonrpc":"2.0", "method":"notifications/progress",
                                "params": { "progressToken": token, "progress": step, "message": message } }));
                        }
                    });
                    let mut running = active.lock().unwrap();
                    *running = None;
                    let _ = reply(id, tool_result(result));
                });
            }
            _ => error(id, -32601, "Method not found")?,
        }
    }
    Ok(())
}
