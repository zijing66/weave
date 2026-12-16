use std::io::{BufRead, Write};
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

static OUT: OnceLock<Mutex<std::io::Stdout>> = OnceLock::new();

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
    let out = OUT.get_or_init(|| Mutex::new(std::io::stdout()));
    let mut guard = out.lock().unwrap();
    let _ = guard.write_all(buf);
    let _ = guard.flush();
}

fn main() {
    let config = Arc::new(Config {
        max_width: AtomicU32::new(1280),
        quality: AtomicU32::new(60),
        fps: AtomicU32::new(15),
        paused: AtomicBool::new(false),
    });
    emit_json(json!({
        "type": "ready",
        "protocol": PROTOCOL,
        "platform": std::env::consts::OS,
        "encoders": ["jpeg"],
    }));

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
                capture = Some(start_capture(pid, prefer, config.clone()));
            }
            "windows" => {
                let roots: Vec<u32> = msg["pids"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|v| v.as_u64()).map(|v| v as u32).collect())
                    .unwrap_or_else(|| vec![msg["pid"].as_u64().unwrap_or(0) as u32]);
                let windows: Vec<Value> = candidate_windows(&roots)
                    .into_iter()
                    .map(|(_, t)| {
                        let Target::Window(w) = &t else { return json!(null) };
                        json!({ "id": w.id, "title": w.title, "pid": platform::window_pid(&t) })
                    })
                    .collect();
                emit_json(json!({ "type": "windows", "windows": windows }));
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

fn start_capture(root_pid: u32, prefer: Option<u32>, config: Arc<Config>) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let (done_tx, done) = mpsc::channel();

    let picked = Arc::new(Mutex::new(None::<u32>));

    let capture_stop = stop.clone();
    let capture_picked = picked.clone();
    thread::spawn(move || {
        // scap 内部多处 unwrap（start_capture 在断开的会话里会 panic）：整段兜住，
        // 把 panic 变成结构化失败面，不让线程静默死掉。
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_capture(root_pid, prefer, config, capture_stop, capture_picked);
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
                std::process::exit(0);
            }
        }
    });

    CaptureHandle { stop, done }
}

fn run_capture(
    root_pid: u32,
    prefer: Option<u32>,
    config: Arc<Config>,
    stop: Arc<AtomicBool>,
    picked: Arc<Mutex<Option<u32>>>,
) {
    let candidates = candidate_windows(&[root_pid]);
    let target = prefer
        .and_then(|id| candidates.iter().find(|(_, t)| matches!(t, Target::Window(w) if w.id == id)))
        .or_else(|| candidates.first())
        .map(|(_, t)| t.clone());
    if let Some(Target::Window(w)) = &target {
        *picked.lock().unwrap() = Some(w.id);
        let others: Vec<Value> = candidates
            .iter()
            .filter(|(_, t)| !matches!(t, Target::Window(o) if o.id == w.id))
            .filter_map(|(_, t)| match t {
                Target::Window(o) => Some(json!({ "id": o.id, "title": o.title })),
                _ => None,
            })
            .collect();
        emit_json(json!({
            "type": "selected",
            "window": { "id": w.id, "pid": platform::window_pid(&target.clone().unwrap()), "title": w.title },
            "candidates": others,
        }));
    } else if cfg!(target_os = "linux") {
        emit_json(json!({ "type": "selected", "window": null, "portal": true }));
    } else {
        emit_json(json!({ "type": "error", "code": "no-window", "message": "no window found for this process" }));
        return;
    }

    // 断开的会话里 WGC 拿不到合成输出（item 尺寸 0x0，帧池创建必失败）：
    // 提前判出来给一句人话，比 scap 内部的 unwrap panic 好读。
    if let Some(t) = &target {
        if let Some((0, _) | (_, 0)) = platform::window_content_size(t) {
            emit_json(json!({
                "type": "error",
                "code": "capture-unavailable",
                "message": "window has no content size (no display output, e.g. disconnected session)",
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
    use windows_capture::settings::{ColorFormat, CursorCaptureSettings, DrawBorderSettings, Settings};
    use windows_capture::window::Window;

    let Target::Window(w) = target else {
        return Err("not a window target".into());
    };
    let (tx, rx) = mpsc::sync_channel::<Frame>(1);
    let settings = Settings::new(
        Window::from_raw_hwnd(w.raw_handle.0),
        CursorCaptureSettings::WithCursor,
        DrawBorderSettings::Default,
        ColorFormat::Bgra8,
        WinFlags {
            tx,
            config: config.clone(),
            last: Instant::now(),
        },
    );
    let control = WinHandler::start_free_threaded(settings).map_err(|e| e.to_string())?;
    let mut control = Some(control);
    let mut error: Option<String> = None;
    while !stop.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(frame) => {
                if let Some(jpeg) = encode(&frame, &config) {
                    emit_frame(&jpeg);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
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
        if is_devtools_title(&w.title) {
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
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, GetWindowThreadProcessId};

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
}
