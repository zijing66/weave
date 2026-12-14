use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows_capture::monitor::Monitor;

fn main() {
    unsafe { let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
    let monitors = Monitor::enumerate().unwrap_or_default();
    println!("monitors={}", monitors.len());
    for m in monitors {
        let item: Result<windows_capture::WindowsCaptureGraphicsCaptureItem, _> = m.try_into();
        match item {
            Ok(item) => match item.Size() {
                Ok(s) => println!("monitor size={}x{}", s.Width, s.Height),
                Err(e) => println!("monitor size FAILED {e:?}"),
            },
            Err(e) => println!("monitor item FAILED {e:?}"),
        }
    }
}
