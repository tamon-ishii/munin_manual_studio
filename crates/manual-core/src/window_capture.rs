// Native recording and capture are owned by Markits.
use std::path::Path;

pub use markits::window_capture::{
    close_window, is_wayland_session, is_window_active, platform_capture_window,
    pointer_targets_window, with_capture_preparation, WindowInfo,
};

fn format_capture_error(stage: &str, error: String) -> String {
    let diag = crate::platform::windows_desktop_diagnostics();
    let zero_hint = if error.contains("0x00000000") {
        " (Win32 API returned failure with GetLastError=0; the process may be on an isolated or non-interactive desktop)"
    } else {
        ""
    };
    if diag.is_empty() {
        format!("{stage} failed: {error}{zero_hint}")
    } else {
        format!("{stage} failed: {error}{zero_hint} [{diag}]")
    }
}

pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    markits::window_capture::list_windows()
        .map_err(|error| format_capture_error("list_windows (EnumWindows)", error))
}

pub fn window_process_ids() -> Result<Vec<(String, u32)>, String> {
    markits::window_capture::window_process_ids()
        .map_err(|error| format_capture_error("window_process_ids", error))
}

pub fn activate_window(window_id: &str) -> Result<WindowInfo, String> {
    markits::window_capture::activate_window(window_id)
        .map_err(|error| format_capture_error(&format!("activate_window({window_id})"), error))
}

pub fn read_window_pixels(
    window_id: &str,
    region: Option<(u32, u32, u32, u32)>,
) -> Result<image::RgbImage, String> {
    markits::window_capture::read_window_pixels(window_id, region)
        .map_err(|error| format_capture_error(&format!("read_window_pixels({window_id})"), error))
}

pub fn capture_window(
    window_id: &str,
    inset: u32,
    destination: &Path,
    include_uimap: bool,
    target_window_id: Option<&str>,
) -> Result<WindowInfo, String> {
    markits::window_capture::capture_window(
        window_id,
        inset,
        destination,
        include_uimap,
        target_window_id,
    )
    .map_err(|error| format_capture_error(&format!("capture_window({window_id})"), error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_error_includes_stage_and_zero_hresult_hint() {
        let formatted = format_capture_error(
            "list_windows (EnumWindows)",
            "この操作を正しく終了しました。 (0x00000000)".into(),
        );
        assert!(formatted.contains("list_windows (EnumWindows)"), "{formatted}");
        assert!(formatted.contains("0x00000000"), "{formatted}");
        assert!(formatted.contains("GetLastError=0"), "{formatted}");
        if cfg!(target_os = "windows") {
            assert!(formatted.contains("session="), "{formatted}");
            assert!(formatted.contains("winsta="), "{formatted}");
            assert!(formatted.contains("desktop="), "{formatted}");
            assert!(formatted.contains("integrity="), "{formatted}");
        }
    }
}
