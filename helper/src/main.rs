//! updraft-helper: native side of Updraft.
//!
//! Talks newline-delimited JSON over stdio with the Electron main process
//! (see src/shared/helper-protocol.ts):
//! - reports every key down/up from a low-level keyboard hook
//! - pastes text into the foreground app (clipboard swap + Ctrl+V, then restore)
//! - presses Enter after a dictation that ended with "send it" (sendEnter)
//! - reports clipboard changes (formats, file paths, the copying app) for Updraft's Clipboard page
//! - keeps listed keys from apps (swallowKeys): Space during a hands-free dictation with Hold Space to mute on
//! - pauses and resumes music and videos while you dictate, when that setting is on (media.rs)
//!
//! Threads:
//! - main thread: installs the hook, owns the clipboard window, pumps Windows messages
//! - writer thread: owns stdout, so the hook callback never blocks on a full pipe
//! - reader thread: parses commands from stdin; stdin EOF means the parent died
//! - paste thread: runs pastes one at a time (they sleep, so never on the reader or hook thread)
//! - media thread: started only on the first media command; pauses and resumes media sessions in order

mod clipboard;
mod input;
mod media;
mod target;

use std::io::{self, BufRead, Write};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, CreateWindowExW, DispatchMessageW, GetMessageW, PostThreadMessageW, SetWindowsHookExW,
    TranslateMessage, UnhookWindowsHookEx, HC_ACTION, HWND_MESSAGE, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, LLKHF_INJECTED, MSG,
    WH_KEYBOARD_LL, WM_CLIPBOARDUPDATE, WM_KEYDOWN, WM_KEYUP, WM_QUIT, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

/// How long to wait for the user to release the hotkey's modifiers before pasting.
const MODIFIER_RELEASE_TIMEOUT: Duration = Duration::from_millis(1000);

static OUT: OnceLock<Sender<String>> = OnceLock::new();

/// A Space let go within this is a tap (src/shared/space-mute.ts, SPACE_TAP_MAX_MS).
const SPACE_TAP_MAX_MS: u32 = 250;

/// Keys kept from apps (swallowKeys). Only the hook thread and the command reader touch it, each for a moment.
struct Swallow {
    /// Keys to keep from apps.
    keys: Vec<u32>,
    /// Kept keys that are down now, so their repeats and release are kept too (even if the list changed meanwhile).
    down: Vec<u32>,
    /// Hook time a kept Space went down, while it can still turn out to be a tap.
    space_down_at: Option<u32>,
}

static SWALLOW: Mutex<Swallow> = Mutex::new(Swallow { keys: Vec::new(), down: Vec::new(), space_down_at: None });
/// False whenever nothing is listed or held down, so the hook skips the lock for everyone who never uses it.
static SWALLOW_ON: AtomicBool = AtomicBool::new(false);

#[derive(PartialEq)]
enum Keep {
    /// Let the key through, as always.
    Pass,
    /// Keep it from apps.
    Swallow,
    /// Keep it, and type the held Space's tap and then this key in its place (Hold Space to mute).
    SpaceFirst,
}

fn set_swallow(vks: Vec<u32>) {
    if let Ok(mut s) = SWALLOW.lock() {
        s.keys = vks;
        SWALLOW_ON.store(!s.keys.is_empty() || !s.down.is_empty(), Ordering::Release);
    }
}

/// Decides, in the hook, whether a key from the keyboard (never one a program pressed) is kept from apps.
fn keep(vk: u32, up: bool, time: u32) -> Keep {
    if !SWALLOW_ON.load(Ordering::Acquire) {
        return Keep::Pass;
    }
    let Ok(mut s) = SWALLOW.lock() else { return Keep::Pass };
    let decision = if up {
        match s.down.iter().position(|&v| v == vk) {
            Some(i) => {
                s.down.swap_remove(i);
                if vk == input::VK_SPACE as u32 {
                    s.space_down_at = None;
                }
                Keep::Swallow
            }
            None => Keep::Pass,
        }
    } else if s.down.contains(&vk) {
        Keep::Swallow // a repeat of a kept key
    } else {
        let mut space_first = false;
        if !input::is_modifier(vk) {
            if let Some(at) = s.space_down_at.take() {
                space_first = time.wrapping_sub(at) <= SPACE_TAP_MAX_MS;
            }
        }
        if space_first {
            Keep::SpaceFirst
        } else if s.keys.contains(&vk) && !input::combo_held(vk) {
            s.down.push(vk);
            if vk == input::VK_SPACE as u32 {
                s.space_down_at = Some(time);
            }
            Keep::Swallow
        } else {
            Keep::Pass
        }
    };
    SWALLOW_ON.store(!s.keys.is_empty() || !s.down.is_empty(), Ordering::Release);
    decision
}

fn emit(value: serde_json::Value) {
    if let Some(tx) = OUT.get() {
        let _ = tx.send(value.to_string());
    }
}

fn log(level: &str, message: impl Into<String>) {
    emit(json!({ "type": "log", "level": level, "message": message.into() }));
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Command {
    Ping { id: String },
    Paste { id: String, text: String, restore_delay_ms: u64 },
    GetForeground { id: String },
    MaskWinKey,
    /// Clipboard picker: bring back the window you were in.
    Focus { id: String, hwnd: usize },
    /// Clipboard page: the app already put the item on the clipboard; just press Ctrl+V (no restore).
    SendPaste { id: String },
    /// Say "send it": press Enter, only if window `hwnd` (when given) is still in front.
    SendEnter {
        id: String,
        #[serde(default)]
        hwnd: Option<usize>,
    },
    /// Clipboard page: put files on the clipboard (as Explorer's Copy does).
    SetFiles { id: String, paths: Vec<String> },
    /// Keep these keys from apps (Space during a hands-free dictation with Hold Space to mute on). Empty stops.
    SwallowKeys { vks: Vec<u32> },
    /// Hold Space to mute: type one space (a tap of a kept Space).
    TapSpace,
    /// Key down with "Pause music and videos" on: pause what's playing, remembered under id.
    MediaPause { id: String },
    /// Key up: no more pausing for id.
    MediaStop { id: String },
    /// Dictation done: play again what was paused for these ids.
    MediaResume { ids: Vec<String> },
    Shutdown,
}

struct PasteJob {
    id: String,
    text: String,
    restore_delay: Duration,
}

/// Work for the paste thread (it sleeps, so never on the reader or hook thread).
enum Job {
    Paste(PasteJob),
    Keys(String),
    Enter { id: String, hwnd: Option<usize> },
}

fn target_json(t: Option<target::Target>) -> serde_json::Value {
    t.map(|t| json!({ "exe": t.exe, "pid": t.pid, "elevated": t.elevated, "hwnd": t.hwnd }))
        .unwrap_or(serde_json::Value::Null)
}

/// Ctrl+V into the app in front, after the hotkey's keys are let go (the clipboard is already set).
fn send_paste(id: &str) -> serde_json::Value {
    let target = target_json(target::foreground());
    if let Err(e) = input::release_modifiers(MODIFIER_RELEASE_TIMEOUT) {
        return json!({ "type": "pasteResult", "id": id, "ok": false, "error": e, "target": target });
    }
    match input::send_ctrl_v() {
        Ok(()) => json!({ "type": "pasteResult", "id": id, "ok": true, "target": target, "restored": false }),
        Err(e) => json!({ "type": "pasteResult", "id": id, "ok": false, "error": e, "target": target }),
    }
}

/// Say "send it": Enter into the app in front. It runs on the paste thread after the paste, whose reply already
/// waited out the restore delay, so the app has taken the text in and no extra wait is needed. Nothing is pressed if
/// the window in front isn't `hwnd` (when given), or if it runs as administrator (Windows would drop the keys).
fn send_enter(id: &str, hwnd: Option<usize>, self_elevated: bool) -> serde_json::Value {
    if let Err(e) = input::release_modifiers(MODIFIER_RELEASE_TIMEOUT) {
        return json!({ "type": "pasteResult", "id": id, "ok": false, "error": e, "target": serde_json::Value::Null });
    }
    // Checked after the modifier wait, right before the key goes out.
    let front = target::foreground();
    let front_hwnd = front.as_ref().map(|t| t.hwnd);
    let front_elevated = front.as_ref().and_then(|t| t.elevated);
    let target = target_json(front);
    if let Some(want) = hwnd {
        if front_hwnd != Some(want) {
            return json!({ "type": "pasteResult", "id": id, "ok": false, "error": "the window in front changed", "target": target });
        }
    }
    if !self_elevated && front_elevated == Some(true) {
        return json!({
            "type": "pasteResult", "id": id, "ok": false, "blocked": "elevated",
            "error": "target app runs as administrator", "target": target,
        });
    }
    match input::send_enter() {
        Ok(()) => json!({ "type": "pasteResult", "id": id, "ok": true, "target": target, "restored": false }),
        Err(e) => json!({ "type": "pasteResult", "id": id, "ok": false, "error": e, "target": target }),
    }
}

/// Reports a clipboard change to the app (formats, file paths and the copying app only).
fn report_clipboard(owner: HWND) {
    match clipboard::describe(owner) {
        Ok(c) => {
            let source = if c.own { serde_json::Value::Null } else { target_json(target::of_window(c.owner).or_else(target::foreground)) };
            emit(json!({
                "type": "clipboard", "sequence": c.sequence, "own": c.own, "private": c.private,
                "text": c.text, "image": c.image, "files": c.files, "source": source,
            }));
        }
        Err(e) => log("warn", format!("clipboard change not read: {e}")),
    }
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let event = match wparam as u32 {
            WM_KEYDOWN | WM_SYSKEYDOWN => Some("down"),
            WM_KEYUP | WM_SYSKEYUP => Some("up"),
            _ => None,
        };
        if let Some(event) = event {
            let info = &*(lparam as *const KBDLLHOOKSTRUCT);
            let injected = info.flags & LLKHF_INJECTED != 0;
            // Keys a program pressed (our own Space and Enter included) always go through.
            let mut decision = if injected { Keep::Pass } else { keep(info.vkCode, event == "up", info.time) };
            if decision == Keep::SpaceFirst {
                if let Err(e) = input::space_then(info.vkCode, info.scanCode, info.flags & LLKHF_EXTENDED != 0) {
                    log("warn", format!("space before key failed: {e}"));
                    decision = Keep::Pass;
                }
            }
            let mut msg = json!({
                "type": "key",
                "event": event,
                "vk": info.vkCode,
                "scan": info.scanCode,
                "injected": injected,
                "time": info.time,
            });
            match decision {
                Keep::Pass => {}
                Keep::Swallow => msg["swallowed"] = json!(true),
                Keep::SpaceFirst => {
                    msg["swallowed"] = json!(true);
                    msg["spaceFirst"] = json!(true);
                }
            }
            emit(msg);
            if decision != Keep::Pass {
                return 1; // kept from the app (SpaceFirst: it was typed again, after the space)
            }
        }
    }
    CallNextHookEx(null_mut(), code, wparam, lparam)
}

fn paste(owner: HWND, job: &PasteJob, self_elevated: bool) -> serde_json::Value {
    let target = target::foreground();
    let target_json = target
        .as_ref()
        .map(|t| json!({ "exe": t.exe, "pid": t.pid, "elevated": t.elevated, "hwnd": t.hwnd }))
        .unwrap_or(serde_json::Value::Null);
    let fail = |error: String| json!({ "type": "pasteResult", "id": job.id, "ok": false, "error": error, "target": target_json });

    let forced = match input::release_modifiers(MODIFIER_RELEASE_TIMEOUT) {
        Ok(forced) => forced,
        Err(e) => return fail(e),
    };

    // A snapshot failure (e.g. clipboard locked) shouldn't stop the paste; we just can't restore.
    let snapshot = clipboard::snapshot(owner).map_err(|e| log("warn", format!("clipboard snapshot failed: {e}"))).ok();
    let sequence = match clipboard::write_text(owner, &job.text) {
        Ok(seq) => seq,
        Err(e) => return fail(e),
    };

    // Windows silently drops input sent from a normal process to an elevated (admin) window.
    // Leave the text on the clipboard so the user can paste it themselves.
    if !self_elevated && target.as_ref().and_then(|t| t.elevated) == Some(true) {
        return json!({
            "type": "pasteResult", "id": job.id, "ok": false, "blocked": "elevated",
            "error": "target app runs as administrator; text left on the clipboard",
            "target": target_json,
        });
    }

    if let Err(e) = input::send_ctrl_v() {
        return fail(e);
    }

    // Give the target time to read the clipboard before we put the old contents back.
    thread::sleep(job.restore_delay);
    let restored = match &snapshot {
        Some(s) => clipboard::restore(owner, s, sequence).unwrap_or_else(|e| {
            log("warn", format!("clipboard restore failed: {e}"));
            false
        }),
        None => false,
    };

    json!({
        "type": "pasteResult", "id": job.id, "ok": true,
        "target": target_json, "restored": restored, "forcedRelease": forced,
    })
}

/// A message-only window to own the clipboard: EmptyClipboard with no owner makes
/// SetClipboardData fail. It lives on the main thread because that thread pumps messages
/// (clipboard notifications are sent synchronously to the owner).
fn create_clipboard_window() -> HWND {
    let class: Vec<u16> = "STATIC".encode_utf16().chain(Some(0)).collect();
    unsafe {
        CreateWindowExW(0, class.as_ptr(), null(), 0, 0, 0, 0, 0, HWND_MESSAGE, null_mut(), GetModuleHandleW(null()), null())
    }
}

fn main() {
    let (tx, rx) = mpsc::channel::<String>();
    OUT.set(tx).expect("output channel already set");

    thread::spawn(move || {
        let stdout = io::stdout();
        let mut out = stdout.lock();
        for line in rx {
            if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
                // Parent closed our stdout; nothing left to talk to.
                std::process::exit(0);
            }
        }
    });

    let clipboard_window = create_clipboard_window();
    if clipboard_window.is_null() {
        log("error", format!("could not create clipboard window: {}", io::Error::last_os_error()));
    }
    let owner = clipboard_window as usize; // HWND isn't Send; pass the raw value.
    let self_elevated = target::self_elevated();

    let (paste_tx, paste_rx) = mpsc::channel::<Job>();
    thread::spawn(move || {
        for job in paste_rx {
            match job {
                Job::Paste(job) => emit(paste(owner as HWND, &job, self_elevated)),
                Job::Keys(id) => emit(send_paste(&id)),
                Job::Enter { id, hwnd } => emit(send_enter(&id, hwnd, self_elevated)),
            }
        }
    });

    let main_thread = unsafe { GetCurrentThreadId() };
    thread::spawn(move || {
        // Started on the first media command only, so it costs nothing while the setting is off.
        let mut media_thread: Option<media::Media> = None;
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            // Some writers (e.g. PowerShell) prefix the stream with a UTF-8 BOM.
            let line = line.trim_start_matches('\u{feff}').trim();
            if line.is_empty() {
                continue;
            }
            match serde_json::from_str::<Command>(line) {
                Ok(Command::Ping { id }) => emit(json!({ "type": "pong", "id": id })),
                Ok(Command::Paste { id, text, restore_delay_ms }) => {
                    let _ = paste_tx.send(Job::Paste(PasteJob { id, text, restore_delay: Duration::from_millis(restore_delay_ms) }));
                }
                Ok(Command::GetForeground { id }) => {
                    emit(json!({ "type": "foreground", "id": id, "target": target_json(target::foreground()) }));
                }
                Ok(Command::Focus { id, hwnd }) => emit(json!({ "type": "focused", "id": id, "ok": target::focus(hwnd) })),
                Ok(Command::SendPaste { id }) => {
                    let _ = paste_tx.send(Job::Keys(id));
                }
                Ok(Command::SendEnter { id, hwnd }) => {
                    let _ = paste_tx.send(Job::Enter { id, hwnd });
                }
                Ok(Command::SetFiles { id, paths }) => {
                    let result = clipboard::write_files(owner as HWND, &paths);
                    emit(json!({ "type": "filesSet", "id": id, "ok": result.is_ok(), "error": result.err() }));
                }
                Ok(Command::SwallowKeys { vks }) => set_swallow(vks),
                Ok(Command::TapSpace) => {
                    if let Err(e) = input::tap_space() {
                        log("warn", format!("space tap failed: {e}"));
                    }
                }
                Ok(Command::MediaPause { id }) => media_thread.get_or_insert_with(|| media::Media::start(emit)).pause(id),
                Ok(Command::MediaStop { id }) => media_thread.get_or_insert_with(|| media::Media::start(emit)).stop(id),
                Ok(Command::MediaResume { ids }) => media_thread.get_or_insert_with(|| media::Media::start(emit)).resume(ids),
                Ok(Command::MaskWinKey) => {
                    if let Err(e) = input::mask_win_key() {
                        log("warn", format!("mask key failed: {e}"));
                    }
                }
                Ok(Command::Shutdown) => break,
                Err(err) => log("warn", format!("bad command {line:?}: {err}")),
            }
        }
        // Shutdown requested or stdin closed: stop the message loop.
        unsafe { PostThreadMessageW(main_thread, WM_QUIT, 0, 0) };
    });

    let hook = unsafe {
        SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), GetModuleHandleW(null_mut()), 0)
    };
    if hook.is_null() {
        log("error", format!("SetWindowsHookExW failed: {}", io::Error::last_os_error()));
        std::process::exit(1);
    }

    // Clipboard changes come to the clipboard window as WM_CLIPBOARDUPDATE (handled in the loop below).
    if !clipboard_window.is_null() && !clipboard::listen(clipboard_window) {
        log("warn", format!("clipboard listener not added: {}", io::Error::last_os_error()));
    }

    emit(json!({ "type": "ready", "version": env!("CARGO_PKG_VERSION"), "elevated": self_elevated }));

    let mut msg: MSG = unsafe { std::mem::zeroed() };
    loop {
        let ret = unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) };
        if ret == 0 || ret == -1 {
            break; // WM_QUIT or error
        }
        if msg.message == WM_CLIPBOARDUPDATE && msg.hwnd == clipboard_window {
            report_clipboard(clipboard_window);
            continue;
        }
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    unsafe { UnhookWindowsHookEx(hook) };
}
