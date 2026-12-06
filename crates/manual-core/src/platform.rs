//! Native executable identity used to match an existing window to a launched app.
use std::path::{Path, PathBuf};

/// Remove the Windows `\\?\` verbatim prefix produced by `fs::canonicalize`,
/// which breaks `cmd.exe`, Explorer, Python/Node tools, and frontend path matching.
pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

pub fn canonical_clean(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize().map(|p| strip_windows_verbatim(&p))
}

/// Prevent background child processes from flashing a console window on Windows.
pub fn no_window(command: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub fn application_executable(program: &str) -> Result<PathBuf, String> {
    let path = Path::new(program);
    #[cfg(target_os = "macos")]
    if path.is_dir() && path.extension().is_some_and(|ext| ext == "app") {
        let output = std::process::Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleExecutable", "raw", "-o", "-"])
            .arg(path.join("Contents/Info.plist"))
            .output()
            .map_err(|e| format!("Cannot read application bundle: {e}"))?;
        if !output.status.success() {
            return Err("Application bundle has no CFBundleExecutable".into());
        }
        let name = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
        let name = name.trim();
        if name.is_empty()
            || Path::new(name).components().count() != 1
            || name == "."
            || name == ".."
        {
            return Err("Invalid application bundle executable".into());
        }
        let executable = path.join("Contents/MacOS").join(name);
        return canonical_clean(&executable)
            .map_err(|e| format!("Application executable is missing: {e}"));
    }
    if path.is_file() {
        return canonical_clean(path).map_err(|e| e.to_string());
    }
    let resolved = crate::agent::which_binary(program)
        .ok_or_else(|| format!("Application executable not found: {program}"))?;
    canonical_clean(&resolved).map_err(|e| e.to_string())
}

pub fn application_executable_in(root: &Path, program: &str) -> Result<PathBuf, String> {
    application_command_in(root, program, &[]).map(|(executable, _)| executable)
}

fn literal_application_in(root: &Path, program: &str) -> Result<PathBuf, String> {
    let path = Path::new(program);
    let project_path = root.join(path);
    if !path.is_absolute() && project_path.exists() {
        return application_executable(&project_path.to_string_lossy());
    }
    application_executable(program)
}

/// Accept a complete launch command while preserving existing unquoted file paths.
/// Quotes group arguments; backslashes are literal so Windows paths survive unchanged.
/// This does not run a shell or expand variables, pipes, or substitutions.
pub fn application_command_in(root: &Path, program: &str, args: &[String]) -> Result<(PathBuf, Vec<String>), String> {
    let program = program.trim();
    if let Ok(executable) = literal_application_in(root, program) {
        return Ok((executable, args.to_vec()));
    }
    let mut words = split_application_command(program)?;
    if words.is_empty() || words[0].is_empty() {
        return Err("起動コマンドを入力してください。".into());
    }
    let executable = literal_application_in(root, &words.remove(0))?;
    words.extend_from_slice(args);
    Ok((executable, words))
}

fn split_application_command(command: &str) -> Result<Vec<String>, String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut started = false;
    for ch in command.chars() {
        if let Some(delimiter) = quote {
            if ch == delimiter { quote = None; } else { word.push(ch); }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
            started = true;
        } else if ch.is_whitespace() {
            if started { words.push(std::mem::take(&mut word)); started = false; }
        } else {
            word.push(ch);
            started = true;
        }
    }
    if quote.is_some() { return Err("起動コマンドの引用符を閉じてください。".into()); }
    if started { words.push(word); }
    Ok(words)
}

/// Follow launcher children as well as direct GUI processes (for example uv -> Python -> app).
pub fn process_descends_from(pid: u32, ancestor: u32) -> bool {
    if pid == ancestor { return true; }
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        struct ProcessEntry {
            size: u32, usage: u32, pid: u32, heap: usize, module: u32,
            threads: u32, parent: u32, priority: i32, flags: u32, name: [u16; 260],
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut std::ffi::c_void;
            fn Process32FirstW(handle: *mut std::ffi::c_void, entry: *mut ProcessEntry) -> i32;
            fn Process32NextW(handle: *mut std::ffi::c_void, entry: *mut ProcessEntry) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        let snapshot = unsafe { CreateToolhelp32Snapshot(2, 0) };
        if snapshot as isize == -1 { return false; }
        let mut entry: ProcessEntry = unsafe { std::mem::zeroed() };
        entry.size = std::mem::size_of::<ProcessEntry>() as u32;
        let mut parents = std::collections::HashMap::new();
        let mut found = unsafe { Process32FirstW(snapshot, &mut entry) };
        while found != 0 {
            parents.insert(entry.pid, entry.parent);
            found = unsafe { Process32NextW(snapshot, &mut entry) };
        }
        unsafe { CloseHandle(snapshot); }
        follows_parent_chain(pid, ancestor, |child| parents.get(&child).copied())
    }
    #[cfg(target_os = "linux")]
    {
        follows_parent_chain(pid, ancestor, |child| {
            let stat = std::fs::read_to_string(format!("/proc/{child}/stat")).ok()?;
            stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
        })
    }
    #[cfg(target_os = "macos")]
    {
        follows_parent_chain(pid, ancestor, |child| {
            let output = std::process::Command::new("/bin/ps")
                .args(["-o", "ppid=", "-p", &child.to_string()])
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            String::from_utf8_lossy(&output.stdout).trim().parse().ok()
        })
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    { false }
}

fn follows_parent_chain(mut pid: u32, ancestor: u32, mut parent: impl FnMut(u32) -> Option<u32>) -> bool {
    for _ in 0..64 {
        if pid == ancestor { return true; }
        let Some(next) = parent(pid) else { return false; };
        if next == 0 || next == pid { return false; }
        pid = next;
    }
    false
}

pub fn process_executable(pid: u32) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/exe")).ok()
    }
    #[cfg(target_os = "macos")]
    {
        #[link(name = "proc")]
        unsafe extern "C" {
            fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, size: u32) -> i32;
        }
        let mut buffer = vec![0u8; 4096];
        let size =
            unsafe { proc_pidpath(pid as i32, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
        if size <= 0 {
            return None;
        }
        let end = buffer.iter().position(|b| *b == 0)?;
        use std::os::unix::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_vec(
            buffer[..end].to_vec(),
        )))
    }
    #[cfg(target_os = "windows")]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
            fn QueryFullProcessImageNameW(
                handle: *mut std::ffi::c_void,
                flags: u32,
                buffer: *mut u16,
                size: *mut u32,
            ) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        let handle = unsafe { OpenProcess(0x1000, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let success =
            unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size) };
        unsafe {
            CloseHandle(handle);
        }
        if success == 0 {
            return None;
        }
        use std::os::windows::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_wide(
            &buffer[..size as usize],
        )))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = pid;
        None
    }
}

#[cfg(target_os = "windows")]
mod windows_desktop {
    use std::ffi::c_void;

    const UOI_NAME: i32 = 2;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_INTEGRITY_LEVEL: u32 = 25;
    const DESKTOP_INTERACTIVE_ACCESS: u32 = 0x0001 | 0x0002 | 0x0008 | 0x0040 | 0x0080 | 0x0100;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenMandatoryLabel {
        label: SidAndAttributes,
    }

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: *mut c_void,
        h_std_output: *mut c_void,
        h_std_error: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: *mut c_void,
        h_thread: *mut c_void,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn GetCurrentProcessId() -> u32;
        fn GetCurrentThreadId() -> u32;
        fn GetLastError() -> u32;
        fn CloseHandle(h: *mut c_void) -> i32;
        fn ProcessIdToSessionId(pid: u32, session_id: *mut u32) -> i32;
        fn CreateProcessW(
            application_name: *const u16,
            command_line: *mut u16,
            process_attributes: *mut c_void,
            thread_attributes: *mut c_void,
            inherit_handles: i32,
            creation_flags: u32,
            environment: *mut c_void,
            current_directory: *const u16,
            startup_info: *mut StartupInfoW,
            process_information: *mut ProcessInformation,
        ) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
        fn TerminateProcess(handle: *mut c_void, exit_code: u32) -> i32;
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetProcessWindowStation() -> *mut c_void;
        fn GetThreadDesktop(thread_id: u32) -> *mut c_void;
        fn GetUserObjectInformationW(
            obj: *mut c_void,
            index: i32,
            info: *mut c_void,
            len: u32,
            needed: *mut u32,
        ) -> i32;
        fn OpenInputDesktop(flags: u32, inherit: i32, desired_access: u32) -> *mut c_void;
        fn OpenDesktopW(
            desktop: *const u16,
            flags: u32,
            inherit: i32,
            desired_access: u32,
        ) -> *mut c_void;
        fn SetThreadDesktop(desktop: *mut c_void) -> i32;
        fn CloseDesktop(desktop: *mut c_void) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(
            process: *mut c_void,
            desired_access: u32,
            token: *mut *mut c_void,
        ) -> i32;
        fn GetTokenInformation(
            token: *mut c_void,
            class: u32,
            info: *mut c_void,
            len: u32,
            return_len: *mut u32,
        ) -> i32;
        fn GetSidSubAuthorityCount(sid: *mut c_void) -> *mut u8;
        fn GetSidSubAuthority(sid: *mut c_void, sub_authority: u32) -> *mut u32;
    }

    fn user_object_name(handle: *mut c_void) -> String {
        if handle.is_null() {
            return format!("null(err={})", unsafe { GetLastError() });
        }
        let mut buf = [0u16; 256];
        let mut needed = 0u32;
        let ok = unsafe {
            GetUserObjectInformationW(
                handle,
                UOI_NAME,
                buf.as_mut_ptr().cast(),
                (buf.len() * 2) as u32,
                &mut needed,
            )
        };
        if ok == 0 {
            return format!("unknown(err={})", unsafe { GetLastError() });
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    fn session_id() -> Option<u32> {
        let mut sid = 0u32;
        let ok = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut sid) };
        (ok != 0).then_some(sid)
    }

    fn integrity_level() -> String {
        let mut token: *mut c_void = std::ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0
            || token.is_null()
        {
            return format!("unknown(err={})", unsafe { GetLastError() });
        }
        let mut needed = 0u32;
        unsafe {
            GetTokenInformation(
                token,
                TOKEN_INTEGRITY_LEVEL,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed == 0 {
            let err = unsafe { GetLastError() };
            unsafe { CloseHandle(token) };
            return format!("unknown(err={err})");
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_INTEGRITY_LEVEL,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        unsafe { CloseHandle(token) };
        if ok == 0 {
            return format!("unknown(err={})", unsafe { GetLastError() });
        }
        let label = unsafe { &*(buf.as_ptr() as *const TokenMandatoryLabel) };
        if label.label.sid.is_null() {
            return "unknown".into();
        }
        let count_ptr = unsafe { GetSidSubAuthorityCount(label.label.sid) };
        if count_ptr.is_null() {
            return "unknown".into();
        }
        let count = unsafe { *count_ptr };
        if count == 0 {
            return "unknown".into();
        }
        let rid_ptr = unsafe { GetSidSubAuthority(label.label.sid, (count - 1) as u32) };
        if rid_ptr.is_null() {
            return "unknown".into();
        }
        let rid = unsafe { *rid_ptr };
        let name = match rid {
            0x0000 => "Untrusted",
            0x1000 => "Low",
            0x2000 => "Medium",
            0x2100 => "MediumPlus",
            0x3000 => "High",
            0x4000 => "System",
            _ => "Other",
        };
        format!("{name}(0x{rid:x})")
    }

    pub(super) fn current_context() -> (Option<u32>, String, String, String) {
        let sid = session_id();
        let winsta = user_object_name(unsafe { GetProcessWindowStation() });
        let desktop = user_object_name(unsafe { GetThreadDesktop(GetCurrentThreadId()) });
        let integrity = integrity_level();
        (sid, winsta, desktop, integrity)
    }

    pub(super) fn diagnostics() -> String {
        let (sid, winsta, desktop, integrity) = current_context();
        let sid = sid
            .map(|id| id.to_string())
            .unwrap_or_else(|| "unknown".into());
        format!("session={sid}, winsta={winsta}, desktop={desktop}, integrity={integrity}")
    }

    pub(super) fn is_interactive_desktop() -> bool {
        let (_, winsta, desktop, _) = current_context();
        winsta.eq_ignore_ascii_case("WinSta0") && desktop.eq_ignore_ascii_case("Default")
    }

    fn quote_windows_arg(arg: &str) -> String {
        if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
            return arg.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes = 0usize;
        for ch in arg.chars() {
            match ch {
                '\\' => backslashes += 1,
                '"' => {
                    out.push_str(&"\\".repeat(backslashes * 2 + 1));
                    out.push('"');
                    backslashes = 0;
                }
                _ => {
                    if backslashes > 0 {
                        out.push_str(&"\\".repeat(backslashes));
                        backslashes = 0;
                    }
                    out.push(ch);
                }
            }
        }
        if backslashes > 0 {
            out.push_str(&"\\".repeat(backslashes * 2));
        }
        out.push('"');
        out
    }

    pub(super) fn relaunch_studio_tools_on_interactive_desktop(
        input: &std::path::Path,
        output: &std::path::Path,
    ) -> Result<bool, String> {
        if is_interactive_desktop() {
            return Ok(false);
        }
        if std::env::var_os("MUNIN_INTERACTIVE_DESKTOP_RELAUNCH").is_some() {
            return Ok(false);
        }
        let initial_diag = diagnostics();
        let exe = std::env::current_exe()
            .map(|p| super::strip_windows_verbatim(&p))
            .map_err(|e| format!("Failed to resolve current executable for interactive desktop relaunch: {e} [{initial_diag}]"))?;
        let input_clean = super::strip_windows_verbatim(input);
        let output_clean = super::strip_windows_verbatim(output);
        let cmd_str = format!(
            "{} --studio-tools {} {}",
            quote_windows_arg(&exe.to_string_lossy()),
            quote_windows_arg(&input_clean.to_string_lossy()),
            quote_windows_arg(&output_clean.to_string_lossy()),
        );
        let app_w: Vec<u16> = exe
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut cmd_w: Vec<u16> = cmd_str
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut desktop_w: Vec<u16> = "WinSta0\\Default\0".encode_utf16().collect();

        let mut si: StartupInfoW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        si.lp_desktop = desktop_w.as_mut_ptr();
        let mut pi: ProcessInformation = unsafe { std::mem::zeroed() };

        std::env::set_var("MUNIN_INTERACTIVE_DESKTOP_RELAUNCH", "1");
        let created = unsafe {
            CreateProcessW(
                app_w.as_ptr(),
                cmd_w.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                0x08000000, // CREATE_NO_WINDOW
                std::ptr::null_mut(),
                std::ptr::null(),
                &mut si,
                &mut pi,
            )
        };
        std::env::remove_var("MUNIN_INTERACTIVE_DESKTOP_RELAUNCH");

        if created == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!(
                "CreateProcessW(lpDesktop=WinSta0\\Default) failed with Win32 error {err} [{initial_diag}]"
            ));
        }

        const WAIT_OBJECT_0: u32 = 0;
        const WAIT_TIMEOUT: u32 = 0x00000102;
        let wait_result = unsafe { WaitForSingleObject(pi.h_process, 360_000) };
        let mut exit_code = 0u32;
        if wait_result == WAIT_TIMEOUT {
            unsafe {
                TerminateProcess(pi.h_process, 1);
                CloseHandle(pi.h_thread);
                CloseHandle(pi.h_process);
            }
            return Err(format!(
                "Interactive desktop worker timed out after 360s [{initial_diag}]"
            ));
        }
        let got_exit = unsafe { GetExitCodeProcess(pi.h_process, &mut exit_code) };
        unsafe {
            CloseHandle(pi.h_thread);
            CloseHandle(pi.h_process);
        }
        if wait_result != WAIT_OBJECT_0 {
            return Err(format!(
                "WaitForSingleObject failed for interactive desktop worker (result=0x{wait_result:x}) [{initial_diag}]"
            ));
        }
        if output_clean.is_file() {
            return Ok(true);
        }
        Err(format!(
            "Interactive desktop worker exited without writing response (exit_code={}, got_exit={}) [{initial_diag}]",
            exit_code,
            got_exit != 0
        ))
    }

    pub(super) fn run_on_interactive_desktop<T, F>(f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        let (_, winsta, desktop, _) = current_context();
        if winsta.eq_ignore_ascii_case("WinSta0") && desktop.eq_ignore_ascii_case("Default") {
            return f();
        }
        let initial_diag = diagnostics();
        let thread_diag = initial_diag.clone();
        let handle = std::thread::Builder::new()
            .name("munin-interactive-desktop".into())
            .spawn(move || -> Result<T, String> {
                let (desktop_handle, opened_via) = unsafe {
                    let input = OpenInputDesktop(0, 0, DESKTOP_INTERACTIVE_ACCESS);
                    if !input.is_null() {
                        (input, "OpenInputDesktop")
                    } else {
                        let input_err = GetLastError();
                        let default_name: Vec<u16> =
                            "Default\0".encode_utf16().collect();
                        let def = OpenDesktopW(
                            default_name.as_ptr(),
                            0,
                            0,
                            DESKTOP_INTERACTIVE_ACCESS,
                        );
                        if !def.is_null() {
                            (def, "OpenDesktopW(Default)")
                        } else {
                            let def_err = GetLastError();
                            return Err(format!(
                                "Failed to open interactive desktop (OpenInputDesktop err={input_err}, OpenDesktopW(Default) err={def_err}; {thread_diag})"
                            ));
                        }
                    }
                };
                let switched = unsafe { SetThreadDesktop(desktop_handle) };
                if switched == 0 {
                    let err = unsafe { GetLastError() };
                    unsafe { CloseDesktop(desktop_handle) };
                    return Err(format!(
                        "Failed to switch thread to interactive desktop via {opened_via} (SetThreadDesktop err={err}; {thread_diag})"
                    ));
                }
                let result = f();
                unsafe { CloseDesktop(desktop_handle) };
                result
            })
            .map_err(|e| format!("Failed to spawn interactive desktop worker thread: {e} ({initial_diag})"))?;
        handle
            .join()
            .map_err(|_| format!("Interactive desktop worker thread panicked ({initial_diag})"))?
    }
}

pub fn windows_desktop_diagnostics() -> String {
    #[cfg(target_os = "windows")]
    {
        windows_desktop::diagnostics()
    }
    #[cfg(not(target_os = "windows"))]
    {
        String::new()
    }
}

pub fn is_on_interactive_desktop() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_desktop::is_interactive_desktop()
    }
    #[cfg(not(target_os = "windows"))]
    {
        true
    }
}

pub fn relaunch_studio_tools_on_interactive_desktop(
    input: &Path,
    output: &Path,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        windows_desktop::relaunch_studio_tools_on_interactive_desktop(input, output)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (input, output);
        Ok(false)
    }
}

pub fn run_on_interactive_desktop<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    #[cfg(target_os = "windows")]
    {
        windows_desktop::run_on_interactive_desktop(f)
    }
    #[cfg(not(target_os = "windows"))]
    {
        f()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launcher_ancestry_follows_multiple_generations_and_rejects_cycles() {
        let parents = [(40, 30), (30, 20), (20, 10)];
        let parent = |pid| parents.iter().find(|(child, _)| *child == pid).map(|(_, parent)| *parent);
        assert!(follows_parent_chain(40, 10, parent));
        assert!(!follows_parent_chain(40, 50, parent));
        assert!(!follows_parent_chain(40, 10, |_| Some(40)));
    }
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_detects_a_real_launcher_child() {
        let mut child = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 30"])
            .spawn().unwrap();
        let matched = process_descends_from(child.id(), std::process::id());
        let unrelated = process_descends_from(child.id(), u32::MAX);
        let _ = child.kill();
        let _ = child.wait();
        assert!(matched);
        assert!(!unrelated);
    }
    #[test]
    fn launch_commands_preserve_paths_and_append_separate_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("app with spaces.exe");
        std::fs::write(&executable, "test").unwrap();
        let expected = canonical_clean(&executable).unwrap();
        assert_eq!(application_command_in(dir.path(), "app with spaces.exe", &[]).unwrap(), (expected.clone(), vec![]));
        let command = format!("\"{}\" run \"script with spaces.py\" ''", executable.display());
        assert_eq!(application_command_in(dir.path(), &command, &["--extra".into()]).unwrap(),
            (expected, vec!["run".to_owned(), "script with spaces.py".into(), "".into(), "--extra".into()]));
        assert_eq!(split_application_command("uv run start_manual_studio.py").unwrap(), vec!["uv", "run", "start_manual_studio.py"]);
        assert_eq!(split_application_command(r#""C:\Program Files\uv.exe" run "C:\my project\main.py""#).unwrap(),
            vec![r"C:\Program Files\uv.exe", "run", r"C:\my project\main.py"]);
        assert!(split_application_command("uv run \"missing quote").is_err());
        assert!(application_command_in(dir.path(), "", &[]).is_err());
        assert_eq!(split_application_command("uv run $(literal) | other").unwrap(), vec!["uv", "run", "$(literal)", "|", "other"]);
    }
    #[test]
    fn current_process_has_the_expected_executable() {
        let expected = canonical_clean(&std::env::current_exe().unwrap()).unwrap();
        assert_eq!(
            canonical_clean(&process_executable(std::process::id()).unwrap()).unwrap(),
            expected
        );
        assert_eq!(
            application_executable(expected.to_str().unwrap()).unwrap(),
            expected
        );
        assert!(application_executable("manual-studio-missing-test-executable").is_err());
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("local-app");
        std::fs::write(&executable, "test").unwrap();
        assert_eq!(
            application_executable_in(dir.path(), "local-app").unwrap(),
            canonical_clean(&executable).unwrap()
        );
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn resolves_the_executable_declared_by_an_app_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Example.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/Info.plist"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Example</string></dict></plist>"#).unwrap();
        let executable = app.join("Contents/MacOS/Example");
        std::fs::write(&executable, "test").unwrap();
        assert_eq!(
            application_executable(app.to_str().unwrap()).unwrap(),
            executable.canonicalize().unwrap()
        );
    }
}
