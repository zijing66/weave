use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use image::codecs::jpeg::JpegEncoder;
use image::imageops::resize;
use image::{ImageBuffer, Rgb, RgbImage};
#[cfg(not(target_os = "windows"))]
use scap::capturer::{Capturer, CapturerBuildError, Options};
#[cfg(not(target_os = "windows"))]
use scap::frame::FrameType;
#[cfg(target_os = "windows")]
use scap::frame::BGRAFrame;
use scap::frame::Frame;
use scap::Target;
use serde_json::{json, Value};
use sysinfo::{Pid, System};

const PROTOCOL: u32 = 1;

struct Config {
    max_width: AtomicU32,
    quality: AtomicU32,
    fps: AtomicU32,
    paused: AtomicBool,
}

enum OutSink {
    Stdout(std::io::Stdout),
    Tcp(Option<(u64, TcpStream)>),
}

static OUT: OnceLock<Mutex<OutSink>> = OnceLock::new();
static ENDPOINT_FILE: OnceLock<PathBuf> = OnceLock::new();

fn out_sink() -> &'static Mutex<OutSink> {
    OUT.get_or_init(|| Mutex::new(OutSink::Stdout(std::io::stdout())))
}

fn emit_json(value: Value) {
    let body = value.to_string();
    let mut buf = Vec::with_capacity(5 + body.len());
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.push(0);
    buf.extend_from_slice(body.as_bytes());
    write_framed(&buf);
}

fn emit_frame(jpeg: &[u8]) {
    let mut buf = Vec::with_capacity(5 + jpeg.len());
    buf.extend_from_slice(&(jpeg.len() as u32).to_le_bytes());
    buf.push(1);
    buf.extend_from_slice(jpeg);
    write_framed(&buf);
}

fn write_framed(buf: &[u8]) {
    let mut guard = out_sink().lock().unwrap();
    let failed = match &mut *guard {
        OutSink::Stdout(out) => {
            let _ = out.write_all(buf);
            let _ = out.flush();
            false
        }
        OutSink::Tcp(Some((_, stream))) => {
            if stream.write_all(buf).is_err() {
                true
            } else {
                let _ = stream.flush();
                false
            }
        }
        OutSink::Tcp(None) => false,
    };
    if failed {
        *guard = OutSink::Tcp(None);
    }
}

fn set_tcp_sink(conn_id: u64, stream: TcpStream) {
    *out_sink().lock().unwrap() = OutSink::Tcp(Some((conn_id, stream)));
}

fn clear_tcp_sink(conn_id: u64) {
    let mut guard = out_sink().lock().unwrap();
    let clear = matches!(&*guard, OutSink::Tcp(Some((id, _))) if *id == conn_id);
    if clear {
        *guard = OutSink::Tcp(None);
    }
}

fn cleanup_endpoint() {
    if let Some(path) = ENDPOINT_FILE.get() {
        let _ = std::fs::remove_file(path);
    }
}

#[derive(Default)]
struct CaptureInfo {
    root_pid: Option<u32>,
    selected: Option<Value>,
    candidates: Vec<Value>,
}

fn new_config() -> Arc<Config> {
    Arc::new(Config {
        max_width: AtomicU32::new(1280),
        quality: AtomicU32::new(60),
        fps: AtomicU32::new(15),
        paused: AtomicBool::new(false),
    })
}

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn file_safe(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn read_local_token(data_dir: &str) -> String {
    let path = PathBuf::from(data_dir).join("local").join("auth.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return String::new();
    };
    value["localToken"].as_str().unwrap_or("").to_string()
}

fn capture_state_json(info: &Arc<Mutex<CaptureInfo>>) -> Value {
    let guard = info.lock().unwrap();
    json!({
        "rootPid": guard.root_pid,
        "selected": guard.selected,
        "candidates": guard.candidates,
    })
}

fn window_value(t: &Target) -> Option<Value> {
    let Target::Window(w) = t else { return None };
    #[cfg(target_os = "windows")]
    let capturable = matches!(platform::window_content_size(t), Some((width, height)) if width > 0 && height > 0);
    #[cfg(not(target_os = "windows"))]
    let capturable = true;
    Some(json!({
        "id": w.id,
        "title": w.title,
        "pid": platform::window_pid(t),
        "minimized": platform::window_minimized(t),
        "capturable": capturable,
    }))
}

fn windows_json(roots: &[u32]) -> Vec<Value> {
    candidate_windows(roots)
        .into_iter()
        .filter_map(|(_, t)| window_value(&t))
        .collect()
}

fn is_ignored_window_title(title: &str) -> bool {
    matches!(
        title.trim(),
        "Microsoft Text Input Application"
            | "Windows Input Experience"
            | "Program Manager"
            | "程序管理器"
            | "weave-pet-window"
            | "Weave Dashboard"
    )
}

/// 全机可见窗口（非 weave 进程树也列，供选择器标记「非 weave 启动」）。
fn all_windows_from(targets: &[Target]) -> Vec<Value> {
    let mut found: Vec<(u64, Target)> = Vec::new();
    for target in targets {
        let Target::Window(w) = target else { continue };
        if is_devtools_title(&w.title) || is_ignored_window_title(&w.title) || w.title.trim().is_empty() {
            continue;
        }
        if platform::window_pid(target).is_none() {
            continue;
        }
        let area = platform::window_area(target);
        if area == 0 {
            continue;
        }
        found.push((area, target.clone()));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().filter_map(|(_, t)| window_value(&t)).collect()
}

fn display_value(t: &Target, primary: Option<u32>) -> Option<Value> {
    let Target::Display(d) = t else { return None };
    Some(json!({
        "id": d.id,
        "title": d.title,
        "primary": primary == Some(d.id),
    }))
}

fn displays_from(targets: &[Target]) -> Vec<Value> {
    let primary = platform::primary_display_id();
    let mut out: Vec<Value> = targets.iter().filter_map(|t| display_value(t, primary)).collect();
    out.sort_by_key(|v| if v["primary"].as_bool().unwrap_or(false) { 0 } else { 1 });
    out
}

fn all_windows_and_displays() -> (Vec<Value>, Vec<Value>) {
    let targets = scap::get_all_targets();
    (all_windows_from(&targets), displays_from(&targets))
}

fn windows_for_msg(msg: &Value) -> (Vec<Value>, Vec<Value>) {
    if msg["all"].as_bool().unwrap_or(false) {
        all_windows_and_displays()
    } else {
        (windows_json(&roots_from_msg(msg)), Vec::new())
    }
}

fn roots_from_msg(msg: &Value) -> Vec<u32> {
    msg["pids"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_u64()).map(|v| v as u32).collect())
        .unwrap_or_else(|| vec![msg["pid"].as_u64().unwrap_or(0) as u32])
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let data_dir = arg_value(&args, "--data-dir");
    let instance_id = arg_value(&args, "--id");
    if let (Some(data_dir), Some(instance_id)) = (data_dir, instance_id) {
        run_server(data_dir, instance_id);
        return;
    }
    run_stdio();
}

fn run_stdio() {
    let config = new_config();
    emit_json(json!({
        "type": "ready",
        "protocol": PROTOCOL,
        "platform": std::env::consts::OS,
        "encoders": ["jpeg"],
    }));

    let info = Arc::new(Mutex::new(CaptureInfo::default()));
    let mut capture: Option<CaptureHandle> = None;
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        match msg["type"].as_str().unwrap_or("") {
            "select" => {
                if let Some(h) = capture.take() {
                    h.stop();
                }
                apply_config(&config, &msg);
                let pid = msg["pid"].as_u64().unwrap_or(0) as u32;
                let prefer = msg["windowId"].as_u64().map(|v| v as u32);
                let display_id = msg["displayId"].as_u64().map(|v| v as u32);
                {
                    let mut guard = info.lock().unwrap();
                    guard.root_pid = Some(pid);
                    guard.selected = None;
                    guard.candidates.clear();
                }
                capture = Some(start_capture(pid, prefer, display_id, config.clone(), Some(info.clone())));
            }
            "windows" => {
                let (windows, displays) = windows_for_msg(&msg);
                emit_json(json!({ "type": "windows", "windows": windows, "displays": displays }));
            }
            "config" => apply_config(&config, &msg),
            "pause" => config.paused.store(true, Ordering::Relaxed),
            "resume" => config.paused.store(false, Ordering::Relaxed),
            "shutdown" => break,
            _ => {}
        }
    }

    if let Some(h) = capture {
        h.stop();
    }
    std::process::exit(0);
}

enum ServerEvent {
    Command(u64, Value),
    Disconnected(u64),
}

fn run_server(data_dir: String, instance_id: String) {
    *out_sink().lock().unwrap() = OutSink::Tcp(None);
    let token = read_local_token(&data_dir);
    if token.is_empty() {
        eprintln!("weave-screen: missing localToken in auth.json");
        std::process::exit(1);
    }
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("weave-screen: bind failed: {e}");
            std::process::exit(1);
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(e) => {
            eprintln!("weave-screen: local_addr failed: {e}");
            std::process::exit(1);
        }
    };
    let _ = listener.set_nonblocking(true);

    let endpoint_path = PathBuf::from(&data_dir)
        .join("cache")
        .join("screen")
        .join(format!("{}.json", file_safe(&instance_id)));
    if let Some(parent) = endpoint_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let started_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let endpoint = json!({
        "pid": std::process::id(),
        "port": port,
        "instanceId": instance_id,
        "protocol": PROTOCOL,
        "startedAt": started_at,
    });
    if std::fs::write(&endpoint_path, endpoint.to_string()).is_err() {
        eprintln!("weave-screen: failed to write endpoint file");
        std::process::exit(1);
    }
    let _ = ENDPOINT_FILE.set(endpoint_path);

    let config = new_config();
    let info = Arc::new(Mutex::new(CaptureInfo::default()));
    let (tx, rx) = mpsc::channel::<ServerEvent>();
    let mut capture: Option<CaptureHandle> = None;
    let mut active_conn: Option<u64> = None;
    let mut next_conn: u64 = 1;
    let mut last_disconnect = Instant::now();

    loop {
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let conn_id = next_conn;
                    next_conn += 1;
                    let Ok(writer) = stream.try_clone() else { continue };
                    set_tcp_sink(conn_id, writer);
                    active_conn = Some(conn_id);
                    let token = token.clone();
                    let info = info.clone();
                    let tx = tx.clone();
                    thread::spawn(move || handle_connection(conn_id, stream, token, info, tx));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }

        while let Ok(event) = rx.try_recv() {
            match event {
                ServerEvent::Command(conn_id, msg) => {
                    if active_conn != Some(conn_id) {
                        continue;
                    }
                    match msg["type"].as_str().unwrap_or("") {
                        "select" => {
                            if let Some(h) = capture.take() {
                                h.stop();
                            }
                            apply_config(&config, &msg);
                            let pid = msg["pid"].as_u64().unwrap_or(0) as u32;
                            let prefer = msg["windowId"].as_u64().map(|v| v as u32);
                            let display_id = msg["displayId"].as_u64().map(|v| v as u32);
                            {
                                let mut guard = info.lock().unwrap();
                                guard.root_pid = Some(pid);
                                guard.selected = None;
                                guard.candidates.clear();
                            }
                            capture = Some(start_capture(pid, prefer, display_id, config.clone(), Some(info.clone())));
                        }
                        "windows" => {
                            let (windows, displays) = windows_for_msg(&msg);
                            emit_json(json!({ "type": "windows", "windows": windows, "displays": displays }));
                        }
                        "config" => apply_config(&config, &msg),
                        "pause" => config.paused.store(true, Ordering::Relaxed),
                        "resume" => config.paused.store(false, Ordering::Relaxed),
                        "shutdown" => {
                            if let Some(h) = capture.take() {
                                h.stop();
                            }
                            cleanup_endpoint();
                            std::process::exit(0);
                        }
                        _ => {}
                    }
                }
                ServerEvent::Disconnected(conn_id) => {
                    if active_conn == Some(conn_id) {
                        active_conn = None;
                        clear_tcp_sink(conn_id);
                        last_disconnect = Instant::now();
                    }
                }
            }
        }

        if active_conn.is_none() && last_disconnect.elapsed() > Duration::from_secs(60) {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    if let Some(h) = capture {
        h.stop();
    }
    cleanup_endpoint();
    std::process::exit(0);
}

fn handle_connection(
    conn_id: u64,
    stream: TcpStream,
    token: String,
    info: Arc<Mutex<CaptureInfo>>,
    tx: mpsc::Sender<ServerEvent>,
) {
    let reader = BufReader::new(stream);
    let mut authed = false;
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if !authed {
            if msg["type"].as_str() != Some("hello") {
                continue;
            }
            if msg["token"].as_str() != Some(token.as_str()) {
                break;
            }
            authed = true;
            emit_json(json!({
                "type": "ready",
                "protocol": PROTOCOL,
                "platform": std::env::consts::OS,
                "encoders": ["jpeg"],
                "state": capture_state_json(&info),
            }));
            continue;
        }
        if tx.send(ServerEvent::Command(conn_id, msg)).is_err() {
            break;
        }
    }
    let _ = tx.send(ServerEvent::Disconnected(conn_id));
}

fn apply_config(config: &Config, msg: &Value) {
    if let Some(v) = msg["maxWidth"].as_u64() {
        config.max_width.store(v as u32, Ordering::Relaxed);
    }
    if let Some(v) = msg["quality"].as_u64() {
        config.quality.store(v as u32, Ordering::Relaxed);
    }
    if let Some(v) = msg["fps"].as_u64() {
        config.fps.store(v as u32, Ordering::Relaxed);
    }
}

struct CaptureHandle {
    stop: Arc<AtomicBool>,
    done: mpsc::Receiver<()>,
}

impl CaptureHandle {
    fn stop(self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.done.recv_timeout(Duration::from_secs(3));
    }
}

fn start_capture(
    root_pid: u32,
    prefer: Option<u32>,
    display_id: Option<u32>,
    config: Arc<Config>,
    info: Option<Arc<Mutex<CaptureInfo>>>,
) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let (done_tx, done) = mpsc::channel();

    let picked = Arc::new(Mutex::new(None::<u32>));

    let capture_stop = stop.clone();
    let capture_picked = picked.clone();
    thread::spawn(move || {
        // scap 内部多处 unwrap（start_capture 在断开的会话里会 panic）：整段兜住，
        // 把 panic 变成结构化失败面，不让线程静默死掉。
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_capture(root_pid, prefer, display_id, config, capture_stop, capture_picked, info);
        }));
        if let Err(payload) = result {
            emit_json(json!({ "type": "error", "code": "capture-failed", "message": panic_message(&payload) }));
        }
        let _ = done_tx.send(());
    });

    // 心跳独立成拍：采集线程可能阻塞在收帧上，窗口消失也要报得出去。
    let tick_stop = stop.clone();
    thread::spawn(move || {
        while !tick_stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_secs(2));
            if tick_stop.load(Ordering::Relaxed) {
                break;
            }
            let window_id = *picked.lock().unwrap();
            let alive = match window_id {
                Some(id) => window_alive(id),
                None => true,
            };
            emit_json(json!({ "type": "tick", "windowAlive": alive }));
            if !alive {
                emit_json(json!({ "type": "window-gone" }));
                cleanup_endpoint();
                std::process::exit(0);
            }
        }
    });

    CaptureHandle { stop, done }
}

fn run_capture(
    root_pid: u32,
    prefer: Option<u32>,
    display_id: Option<u32>,
    config: Arc<Config>,
    stop: Arc<AtomicBool>,
    picked: Arc<Mutex<Option<u32>>>,
    info: Option<Arc<Mutex<CaptureInfo>>>,
) {
    let desktop = root_pid == 0;
    let candidates = if desktop {
        Vec::new()
    } else {
        candidate_windows(&[root_pid])
    };
    let target = if desktop {
        if cfg!(target_os = "linux") {
            None
        } else {
            let displays: Vec<Target> = scap::get_all_targets()
                .into_iter()
                .filter(|t| matches!(t, Target::Display(_)))
                .collect();
            display_id
                .and_then(|id| displays.iter().find(|t| matches!(t, Target::Display(d) if d.id == id)).cloned())
                .or_else(|| displays.into_iter().next())
        }
    } else if let Some(id) = prefer {
        candidates
            .iter()
            .find(|(_, t)| matches!(t, Target::Window(w) if w.id == id))
            .map(|(_, t)| t.clone())
    } else {
        candidates
            .iter()
            .find(|(_, t)| platform::window_pid(t) == Some(root_pid) && !platform::window_minimized(t))
            .or_else(|| candidates.iter().find(|(_, t)| platform::window_pid(t) == Some(root_pid)))
            .or_else(|| candidates.iter().find(|(_, t)| !platform::window_minimized(t)))
            .or_else(|| candidates.first())
            .map(|(_, t)| t.clone())
    };
    if let Some(Target::Display(d)) = &target {
        let selected_window = json!({
            "id": d.id,
            "displayId": d.id,
            "pid": null,
            "title": d.title,
            "desktop": true,
        });
        if let Some(info) = &info {
            let mut guard = info.lock().unwrap();
            guard.root_pid = Some(root_pid);
            guard.selected = Some(selected_window.clone());
            guard.candidates.clear();
        }
        emit_json(json!({
            "type": "selected",
            "window": selected_window,
            "candidates": [],
        }));
    } else if let Some(Target::Window(w)) = &target {
        *picked.lock().unwrap() = Some(w.id);
        let others: Vec<Value> = candidates
            .iter()
            .filter(|(_, t)| !matches!(t, Target::Window(o) if o.id == w.id))
            .filter_map(|(_, t)| match t {
                Target::Window(o) => Some(json!({ "id": o.id, "title": o.title })),
                _ => None,
            })
            .collect();
        let selected_window = json!({
            "id": w.id,
            "pid": platform::window_pid(&target.clone().unwrap()),
            "title": w.title,
        });
        if let Some(info) = &info {
            let mut guard = info.lock().unwrap();
            guard.root_pid = Some(root_pid);
            guard.selected = Some(selected_window.clone());
            guard.candidates = others.clone();
        }
        emit_json(json!({
            "type": "selected",
            "window": selected_window,
            "candidates": others,
        }));
    } else if prefer.is_some() {
        if let Some(info) = &info {
            let mut guard = info.lock().unwrap();
            guard.root_pid = Some(root_pid);
            guard.selected = None;
            guard.candidates.clear();
        }
        emit_json(json!({ "type": "error", "code": "no-window", "message": "selected window is gone" }));
        return;
    } else if cfg!(target_os = "linux") {
        if let Some(info) = &info {
            let mut guard = info.lock().unwrap();
            guard.root_pid = Some(root_pid);
            guard.selected = None;
            guard.candidates.clear();
        }
        emit_json(json!({ "type": "selected", "window": null, "portal": true }));
    } else {
        if let Some(info) = &info {
            let mut guard = info.lock().unwrap();
            guard.root_pid = Some(root_pid);
            guard.selected = None;
            guard.candidates.clear();
        }
        emit_json(json!({ "type": "error", "code": "no-window", "message": "no window found for this process" }));
        return;
    }

    // 断开的会话里 WGC 拿不到合成输出（item 尺寸 0x0，帧池创建必失败）：
    // 提前判出来给一句人话，比 scap 内部的 unwrap panic 好读。
    if let Some(t) = &target {
        if platform::window_minimized(t) {
            platform::restore_window(t);
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(50));
                if !platform::window_minimized(t) {
                    break;
                }
            }
        }
        if let Some((0, _) | (_, 0)) = platform::window_content_size(t) {
            emit_json(json!({
                "type": "error",
                "code": "capture-unavailable",
                "message": "window has no content size (no display output, e.g. disconnected session)",
            }));
            return;
        }
        if platform::window_minimized(t) {
            emit_json(json!({
                "type": "error",
                "code": "window-minimized",
                "message": "window is minimized; restore it to preview",
            }));
            return;
        }
    }

    #[cfg(target_os = "windows")]
    {
        let Some(target) = target else {
            emit_json(json!({ "type": "error", "code": "capture-failed", "message": "no window target" }));
            return;
        };
        if let Err(message) = run_capture_windows(&target, config, stop) {
            emit_json(json!({ "type": "error", "code": "capture-failed", "message": message }));
        }
        return;
    }

    #[cfg(not(target_os = "windows"))]
    {
    let options = Options {
        fps: config.fps.load(Ordering::Relaxed).clamp(1, 30),
        target,
        show_cursor: true,
        output_type: FrameType::BGRAFrame,
        ..Default::default()
    };
    let mut capturer = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| Capturer::build(options))) {
        Ok(Ok(c)) => c,
        Ok(Err(CapturerBuildError::PermissionNotGranted)) => {
            emit_json(json!({ "type": "error", "code": "permission-denied", "message": "screen recording permission not granted" }));
            return;
        }
        Ok(Err(e)) => {
            emit_json(json!({ "type": "error", "code": "capture-failed", "message": e.to_string() }));
            return;
        }
        Err(payload) => {
            emit_json(json!({ "type": "error", "code": "capture-failed", "message": panic_message(&payload) }));
            return;
        }
    };
    capturer.start_capture();

    let mut last_emit = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        let frame = match capturer.get_next_frame() {
            Ok(f) => f,
            Err(_) => {
                emit_json(json!({ "type": "error", "code": "capture-failed", "message": "capture stream ended" }));
                return;
            }
        };
        if config.paused.load(Ordering::Relaxed) {
            continue;
        }
        let fps = config.fps.load(Ordering::Relaxed).max(1) as u64;
        if last_emit.elapsed() < Duration::from_millis(1000 / fps) {
            continue;
        }
        last_emit = Instant::now();
        if let Some(jpeg) = encode(&frame, &config) {
            emit_frame(&jpeg);
        }
    }
    capturer.stop_capture();
    }
}

/// Windows 走 windows-capture 直连：scap 的 buffer_crop 在部分显示驱动上会 panic
/// （GPU 设备实例已暂停），这里整帧读回并把失败作为普通错误返回，不再崩进程。
#[cfg(target_os = "windows")]
struct WinFlags {
    tx: mpsc::SyncSender<Frame>,
    config: Arc<Config>,
    last: Instant,
}

#[cfg(target_os = "windows")]
struct WinHandler {
    tx: mpsc::SyncSender<Frame>,
    config: Arc<Config>,
    last: Instant,
}

#[cfg(target_os = "windows")]
impl windows_capture::capture::GraphicsCaptureApiHandler for WinHandler {
    type Flags = WinFlags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: windows_capture::capture::Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self {
            tx: ctx.flags.tx,
            config: ctx.flags.config,
            last: ctx.flags.last,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut windows_capture::frame::Frame,
        _: windows_capture::graphics_capture_api::InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        if self.config.paused.load(Ordering::Relaxed) {
            return Ok(());
        }
        let fps = self.config.fps.load(Ordering::Relaxed).max(1) as u64;
        if self.last.elapsed() < Duration::from_millis(1000 / fps) {
            return Ok(());
        }
        self.last = Instant::now();
        let width = frame.width() as i32;
        let height = frame.height() as i32;
        let mut buffer = frame.buffer()?;
        let data = buffer.as_nopadding_buffer()?.to_vec();
        let display_time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let _ = self.tx.try_send(Frame::BGRA(BGRAFrame {
            display_time,
            width,
            height,
            data,
        }));
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn run_capture_windows(
    target: &Target,
    config: Arc<Config>,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    use windows_capture::capture::GraphicsCaptureApiHandler;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{ColorFormat, CursorCaptureSettings, DrawBorderSettings, Settings};
    use windows_capture::window::Window;

    let (tx, rx) = mpsc::sync_channel::<Frame>(1);
    let flags = || WinFlags {
        tx: tx.clone(),
        config: config.clone(),
        last: Instant::now(),
    };
    let control = match target {
        Target::Window(w) => WinHandler::start_free_threaded(Settings::new(
            Window::from_raw_hwnd(w.raw_handle.0),
            CursorCaptureSettings::WithCursor,
            DrawBorderSettings::Default,
            ColorFormat::Bgra8,
            flags(),
        )),
        Target::Display(d) => WinHandler::start_free_threaded(Settings::new(
            Monitor::from_raw_hmonitor(d.raw_handle.0),
            CursorCaptureSettings::WithCursor,
            DrawBorderSettings::Default,
            ColorFormat::Bgra8,
            flags(),
        )),
    }
    .map_err(|e| e.to_string())?;
    let mut control = Some(control);
    let mut error: Option<String> = None;
    let started = Instant::now();
    let mut got_frame = false;
    while !stop.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(frame) => {
                got_frame = true;
                if let Some(jpeg) = encode(&frame, &config) {
                    emit_frame(&jpeg);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // 断开会话里 WGC 可能不产帧，退回 PrintWindow 抓窗口位图。
                if !got_frame && started.elapsed() >= Duration::from_millis(1500) {
                    if let Target::Window(w) = target {
                        if let Some(c) = control.take() {
                            let _ = c.stop();
                        }
                        return run_printwindow_fallback(w.raw_handle, config, stop);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(c) = control.take() {
                    error = Some(match c.wait() {
                        Ok(()) => "capture stream ended".to_string(),
                        Err(e) => format!("{e}"),
                    });
                }
                break;
            }
        }
    }
    if let Some(c) = control.take() {
        let _ = c.stop();
    }
    match error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

#[cfg(target_os = "windows")]
fn capture_window_gdi(hwnd: windows::Win32::Foundation::HWND) -> Option<Frame> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject,
    };
    use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, PW_RENDERFULLCONTENT};
    unsafe {
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return None;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0 || height <= 0 {
            return None;
        }
        let screen = GetDC(HWND::default());
        if screen.0.is_null() {
            return None;
        }
        let mem = CreateCompatibleDC(screen);
        if mem.0.is_null() {
            ReleaseDC(HWND::default(), screen);
            return None;
        }
        let bmp = CreateCompatibleBitmap(screen, width, height);
        if bmp.0.is_null() {
            let _ = DeleteDC(mem);
            ReleaseDC(HWND::default(), screen);
            return None;
        }
        let old = SelectObject(mem, bmp);
        let ok = PrintWindow(hwnd, mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();
        let mut data = vec![0u8; width as usize * height as usize * 4];
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default()],
        };
        let lines = if ok {
            GetDIBits(
                mem,
                bmp,
                0,
                height as u32,
                Some(data.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        let _ = SelectObject(mem, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem);
        ReleaseDC(HWND::default(), screen);
        if lines == 0 {
            return None;
        }
        let display_time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        Some(Frame::BGRA(BGRAFrame {
            display_time,
            width,
            height,
            data,
        }))
    }
}

#[cfg(target_os = "windows")]
fn run_printwindow_fallback(
    hwnd: windows::Win32::Foundation::HWND,
    config: Arc<Config>,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    let mut failures = 0u32;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        if config.paused.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        let fps = config.fps.load(Ordering::Relaxed).max(1) as u64;
        if last_emit.elapsed() < Duration::from_millis(1000 / fps) {
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }
        last_emit = Instant::now();
        match capture_window_gdi(hwnd) {
            Some(frame) => {
                failures = 0;
                if let Some(jpeg) = encode(&frame, &config) {
                    emit_frame(&jpeg);
                }
            }
            None => {
                failures += 1;
                if failures >= 30 {
                    return Err("window capture unavailable (PrintWindow failed)".into());
                }
            }
        }
    }
    Ok(())
}

fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "capturer panicked".into())
}

fn encode(frame: &Frame, config: &Config) -> Option<Vec<u8>> {
    let (width, height, data, bgr) = match frame {
        Frame::BGRA(f) => (f.width, f.height, &f.data, true),
        Frame::BGR0(f) => (f.width, f.height, &f.data, true),
        Frame::BGRx(f) => (f.width, f.height, &f.data, true),
        Frame::XBGR(f) => (f.width, f.height, &f.data, true),
        Frame::RGB(f) => (f.width, f.height, &f.data, false),
        Frame::RGBx(f) => (f.width, f.height, &f.data, false),
        Frame::YUVFrame(_) => return None,
    };
    let (width, height) = (width as u32, height as u32);
    if width == 0 || height == 0 || data.len() < (width * height * 4) as usize {
        return None;
    }
    let rgb: RgbImage = ImageBuffer::from_fn(width, height, |x, y| {
        let i = ((y * width + x) * 4) as usize;
        if bgr {
            Rgb([data[i + 2], data[i + 1], data[i]])
        } else {
            Rgb([data[i], data[i + 1], data[i + 2]])
        }
    });
    let max_width = config.max_width.load(Ordering::Relaxed).clamp(320, 1920);
    let image = if width > max_width {
        let scale = max_width as f32 / width as f32;
        resize(
            &rgb,
            max_width,
            ((height as f32 * scale) as u32).max(1),
            image::imageops::FilterType::Triangle,
        )
    } else {
        rgb
    };
    let quality = config.quality.load(Ordering::Relaxed).clamp(10, 100) as u8;
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&image)
        .ok()?;
    Some(out)
}

fn window_alive(id: u32) -> bool {
    if cfg!(target_os = "linux") {
        return true;
    }
    scap::get_all_targets()
        .iter()
        .any(|t| matches!(t, Target::Window(w) if w.id == id))
}

fn is_devtools_title(title: &str) -> bool {
    let t = title.trim_start();
    t.starts_with("DevTools") || t.starts_with("Developer Tools")
}

/// 这些进程（含子树）可见的窗口，按面积降序（首个 = 自动选择的那个）。
/// 多根一次枚举：scap 全量窗口列举很贵，逐根调用会把发现拖到几十秒。
fn candidate_windows(roots: &[u32]) -> Vec<(u64, Target)> {
    let targets = scap::get_all_targets();
    let roots: Vec<u32> = roots.iter().copied().filter(|p| *p != 0).collect();
    if targets.is_empty() || roots.is_empty() {
        return Vec::new();
    }
    let mut system = System::new_all();
    system.refresh_all();
    let mut pids: Vec<u32> = roots.clone();
    let mut frontier: Vec<u32> = roots;
    while let Some(parent) = frontier.pop() {
        for (pid, proc_) in system.processes() {
            if proc_.parent() == Some(Pid::from_u32(parent)) {
                let child = pid.as_u32();
                if !pids.contains(&child) {
                    pids.push(child);
                    frontier.push(child);
                }
            }
        }
    }
    let mut found: Vec<(u64, Target)> = Vec::new();
    for target in targets {
        let Target::Window(w) = &target else { continue };
        if is_devtools_title(&w.title) || is_ignored_window_title(&w.title) || w.title.trim().is_empty() {
            continue;
        }
        let Some(pid) = platform::window_pid(&target) else { continue };
        if !pids.contains(&pid) {
            continue;
        }
        let area = platform::window_area(&target);
        if area == 0 {
            continue;
        }
        found.push((area, target));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found
}

#[cfg(target_os = "windows")]
mod platform {
    use scap::Target;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, GetWindowThreadProcessId, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    pub fn window_pid(target: &Target) -> Option<u32> {
        let Target::Window(w) = target else { return None };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(w.raw_handle, Some(&mut pid)) };
        (pid != 0).then_some(pid)
    }

    pub fn window_area(target: &Target) -> u64 {
        let Target::Window(w) = target else { return 0 };
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(w.raw_handle, &mut rect) }.is_err() {
            return 0;
        }
        let width = (rect.right - rect.left).max(0) as u64;
        let height = (rect.bottom - rect.top).max(0) as u64;
        width * height
    }

    pub fn window_content_size(target: &Target) -> Option<(i32, i32)> {
        let Target::Window(w) = target else { return None };
        let wc = windows_capture::window::Window::from_raw_hwnd(w.raw_handle.0);
        let item: windows_capture::WindowsCaptureGraphicsCaptureItem = wc.try_into().ok()?;
        let size = item.Size().ok()?;
        Some((size.Width, size.Height))
    }

    pub fn window_minimized(target: &Target) -> bool {
        let Target::Window(w) = target else { return false };
        unsafe { IsIconic(w.raw_handle).as_bool() }
    }

    pub fn restore_window(target: &Target) -> bool {
        let Target::Window(w) = target else { return false };
        unsafe {
            let _ = ShowWindow(w.raw_handle, SW_RESTORE);
            let _ = SetForegroundWindow(w.raw_handle);
        }
        true
    }

    pub fn primary_display_id() -> Option<u32> {
        windows_capture::monitor::Monitor::primary()
            .ok()
            .map(|m| m.as_raw_hmonitor() as u32)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use core_foundation::base::{CFTypeRef, TCFType};
    use core_foundation::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
    use core_foundation::number::{CFNumber, CFNumberRef};
    use core_foundation::string::CFString;
    use core_graphics_helmer_fork::window::{
        copy_window_info, kCGWindowBounds, kCGWindowListOptionIncludingWindow, kCGWindowOwnerPID,
    };
    use scap::Target;

    fn info_of(target: &Target) -> Option<core_foundation::base::ItemRef<core_foundation::base::CFType>> {
        let Target::Window(w) = target else { return None };
        copy_window_info(kCGWindowListOptionIncludingWindow, w.raw_handle)?.get(0)
    }

    fn value_of(dict: CFTypeRef, key: core_foundation::string::CFStringRef) -> Option<CFTypeRef> {
        let key = unsafe { CFString::wrap_under_get_rule(key) };
        let value = unsafe { CFDictionaryGetValue(dict as CFDictionaryRef, key.as_CFTypeRef()) };
        (!value.is_null()).then_some(value)
    }

    pub fn window_pid(target: &Target) -> Option<u32> {
        let info = info_of(target)?;
        let value = value_of(info.as_CFTypeRef(), unsafe { kCGWindowOwnerPID })?;
        let number = unsafe { CFNumber::wrap_under_get_rule(value as CFNumberRef) };
        number.to_i64().map(|v| v as u32)
    }

    pub fn window_content_size(_target: &Target) -> Option<(i32, i32)> {
        None
    }

    pub fn window_minimized(_target: &Target) -> bool {
        false
    }

    pub fn restore_window(_target: &Target) -> bool {
        false
    }

    pub fn window_area(target: &Target) -> u64 {
        let Some(info) = info_of(target) else { return 0 };
        let Some(value) = value_of(info.as_CFTypeRef(), unsafe { kCGWindowBounds }) else { return 0 };
        let dict = unsafe { core_foundation::dictionary::CFDictionary::<CFString, CFNumber>::wrap_under_get_rule(value as CFDictionaryRef) };
        let key_w = CFString::from_static_string("Width");
        let key_h = CFString::from_static_string("Height");
        let width = dict.find(&key_w).and_then(|n| n.to_i64()).unwrap_or(0).max(0) as u64;
        let height = dict.find(&key_h).and_then(|n| n.to_i64()).unwrap_or(0).max(0) as u64;
        width * height
    }

    pub fn primary_display_id() -> Option<u32> {
        Some(unsafe { core_graphics_helmer_fork::display::CGMainDisplayID() })
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use scap::Target;

    pub fn window_pid(_target: &Target) -> Option<u32> {
        None
    }

    pub fn window_area(_target: &Target) -> u64 {
        0
    }

    pub fn window_content_size(_target: &Target) -> Option<(i32, i32)> {
        None
    }

    pub fn window_minimized(_target: &Target) -> bool {
        false
    }

    pub fn restore_window(_target: &Target) -> bool {
        false
    }

    pub fn primary_display_id() -> Option<u32> {
        None
    }
}
