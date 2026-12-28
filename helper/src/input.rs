//! Synthesized keyboard input: modifier cleanup, Ctrl+V, Enter, and Space for Hold Space to mute.

use std::io;
use std::mem::size_of;
use std::thread::sleep;
use std::time::{Duration, Instant};

use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
};

const VK_CONTROL: u16 = 0x11;
const VK_V: u16 = 0x56;
pub const VK_SPACE: u16 = 0x20;
const VK_RETURN: u16 = 0x0D;
const VK_LWIN: u16 = 0x5B;
const VK_RWIN: u16 = 0x5C;
/// Unassigned virtual key. Tapping it while Win is held makes Windows treat the Win press as
/// part of a combo, so releasing Win doesn't open the Start menu (the AutoHotkey "menu mask" trick).
const VK_MASK: u16 = 0xE8;

const MODIFIERS: [(u16, &str); 8] = [
    (0xA0, "LShift"), (0xA1, "RShift"), (0xA2, "LCtrl"), (0xA3, "RCtrl"),
    (0xA4, "LAlt"), (0xA5, "RAlt"), (VK_LWIN, "LWin"), (VK_RWIN, "RWin"),
];

fn key(vk: u16, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { 0 }, time: 0, dwExtraInfo: 0 },
        },
    }
}

fn send(inputs: &[INPUT]) -> Result<(), String> {
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!("SendInput sent {sent}/{} events: {}", inputs.len(), io::Error::last_os_error()));
    }
    Ok(())
}

fn is_down(vk: u16) -> bool {
    (unsafe { GetAsyncKeyState(vk as i32) } as u16) & 0x8000 != 0
}

fn held_modifiers() -> Vec<(u16, &'static str)> {
    MODIFIERS.iter().copied().filter(|(vk, _)| is_down(*vk)).collect()
}

/// Suppress the Start menu for a Win key that is currently held.
pub fn mask_win_key() -> Result<(), String> {
    send(&[key(VK_MASK, false), key(VK_MASK, true)])
}

/// Wait for the user to let go of modifiers (they were probably holding the hotkey), so
/// our Ctrl+V isn't seen as e.g. Win+Ctrl+V. If they're still held after `timeout`,
/// release them synthetically. Returns the names of keys that had to be force-released.
pub fn release_modifiers(timeout: Duration) -> Result<Vec<&'static str>, String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if held_modifiers().is_empty() {
            return Ok(Vec::new());
        }
        sleep(Duration::from_millis(10));
    }
    let held = held_modifiers();
    if held.iter().any(|(vk, _)| *vk == VK_LWIN || *vk == VK_RWIN) {
        mask_win_key()?;
    }
    let ups: Vec<INPUT> = held.iter().map(|(vk, _)| key(*vk, true)).collect();
    if !ups.is_empty() {
        send(&ups)?;
    }
    Ok(held.into_iter().map(|(_, name)| name).collect())
}

/// Ctrl, Alt or Win held (and for Space, Shift too): a key that's part of a combo is never kept from apps.
pub fn combo_held(vk: u32) -> bool {
    let shift = vk == VK_SPACE as u32;
    MODIFIERS.iter().any(|(m, _)| (shift || !matches!(*m, 0xA0 | 0xA1)) && is_down(*m))
}

/// Is this a modifier key (either side, or the side-less codes)?
pub fn is_modifier(vk: u32) -> bool {
    matches!(vk, 0x10 | 0x11 | 0x12 | 0x14 | 0x5B | 0x5C | 0xA0..=0xA5)
}

/// Hold Space to mute: one Space press (a tap of a Space the hook kept from the app).
pub fn tap_space() -> Result<(), String> {
    send(&[key(VK_SPACE, false), key(VK_SPACE, true)])
}

/// Hold Space to mute: another key went down during a Space tap. Types the space first, then that key's press as it
/// came (same key, scan code and extended flag), so fast typing keeps its order.
pub fn space_then(vk: u32, scan: u32, extended: bool) -> Result<(), String> {
    let press = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk as u16,
                wScan: scan as u16,
                dwFlags: if extended { KEYEVENTF_EXTENDEDKEY } else { 0 },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send(&[key(VK_SPACE, false), key(VK_SPACE, true), press])
}

pub fn send_ctrl_v() -> Result<(), String> {
    send(&[key(VK_CONTROL, false), key(VK_V, false), key(VK_V, true), key(VK_CONTROL, true)])
}

/// Say "send it": one Enter press (the main Enter key, so no extended-key flag).
pub fn send_enter() -> Result<(), String> {
    send(&[key(VK_RETURN, false), key(VK_RETURN, true)])
}
