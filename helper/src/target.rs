//! Which app is in the foreground, and can we send input to it?

use std::mem::{size_of, zeroed};
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND};
use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows_sys::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, IsWindow, SetForegroundWindow, ShowWindow,
    SW_RESTORE,
};

pub struct Target {
    pub exe: String,
    pub pid: u32,
    /// None when the process couldn't be queried.
    pub elevated: Option<bool>,
    /// The window (to bring it back to the front later).
    pub hwnd: usize,
}

fn token_elevated(process: HANDLE) -> Option<bool> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let mut elevation: TOKEN_ELEVATION = zeroed();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut _ as *mut _,
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        );
        CloseHandle(token);
        (ok != 0).then_some(elevation.TokenIsElevated != 0)
    }
}

pub fn self_elevated() -> bool {
    token_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false)
}

pub fn foreground() -> Option<Target> {
    of_window(unsafe { GetForegroundWindow() })
}

/// The app a window belongs to (e.g. the clipboard's owner: the app that copied).
pub fn of_window(hwnd: HWND) -> Option<Target> {
    unsafe {
        if hwnd.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Some(Target { exe: "unknown".into(), pid, elevated: None, hwnd: hwnd as usize });
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let exe = if QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0 {
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            path.rsplit('\\').next().unwrap_or(&path).to_string()
        } else {
            "unknown".into()
        };
        let elevated = token_elevated(process);
        CloseHandle(process);
        Some(Target { exe, pid, elevated, hwnd: hwnd as usize })
    }
}

/// Brings a window back to the front (the app you were in before the clipboard picker opened). Windows only lets
/// the foreground app move focus, so this briefly joins the foreground window's input queue, as launchers do.
pub fn focus(hwnd: usize) -> bool {
    let target = hwnd as HWND;
    unsafe {
        if IsWindow(target) == 0 {
            return false;
        }
        if IsIconic(target) != 0 {
            ShowWindow(target, SW_RESTORE);
        }
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, null_mut());
        let me = GetCurrentThreadId();
        let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, 1) != 0;
        let ok = SetForegroundWindow(target) != 0;
        BringWindowToTop(target);
        if attached {
            AttachThreadInput(me, fg_thread, 0);
        }
        ok
    }
}
