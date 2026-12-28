//! Clipboard snapshot / write / restore, so pasting dictated text doesn't destroy what the
//! user had copied.

use std::io;
use std::thread::sleep;
use std::time::Duration;

use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HWND};
use windows_sys::Win32::System::DataExchange::{
    AddClipboardFormatListener, CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardOwner, GetClipboardSequenceNumber, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};

const CF_UNICODETEXT: u32 = 13;

/// Formats whose clipboard handle is not plain HGLOBAL memory (GDI objects, metafiles,
/// owner-drawn, private handles). They can't be copied byte-for-byte, so they're skipped;
/// Windows re-synthesizes CF_BITMAP from CF_DIB anyway.
fn is_non_memory_format(format: u32) -> bool {
    matches!(format, 2 /* BITMAP */ | 3 /* METAFILEPICT */ | 9 /* PALETTE */ | 14 /* ENHMETAFILE */
        | 0x80 /* OWNERDISPLAY */ | 0x82 /* DSPBITMAP */ | 0x83 /* DSPMETAFILEPICT */ | 0x8E /* DSPENHMETAFILE */)
        || (0x200..=0x3FF).contains(&format) // CF_PRIVATEFIRST..CF_GDIOBJLAST
}

/// What was on the clipboard before we replaced it.
pub struct Snapshot {
    items: Vec<(u32, Vec<u8>)>,
}

/// RAII guard: the clipboard is a global lock, so always close it.
struct Open;

impl Open {
    fn new(owner: HWND) -> Result<Open, String> {
        // Another app may hold the clipboard briefly; retry for ~200 ms.
        for _ in 0..20 {
            if unsafe { OpenClipboard(owner) } != 0 {
                return Ok(Open);
            }
            sleep(Duration::from_millis(10));
        }
        Err(format!("clipboard is busy: {}", io::Error::last_os_error()))
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

fn alloc_global(bytes: &[u8]) -> Result<HANDLE, String> {
    unsafe {
        let h = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1));
        if h.is_null() {
            return Err(format!("GlobalAlloc failed: {}", io::Error::last_os_error()));
        }
        let p = GlobalLock(h) as *mut u8;
        if p.is_null() {
            GlobalFree(h);
            return Err(format!("GlobalLock failed: {}", io::Error::last_os_error()));
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
        GlobalUnlock(h);
        Ok(h)
    }
}

/// Must be called with the clipboard open. On success the system owns the memory.
fn set_format(format: u32, bytes: &[u8]) -> Result<(), String> {
    let h = alloc_global(bytes)?;
    if unsafe { SetClipboardData(format, h) }.is_null() {
        unsafe { GlobalFree(h) };
        return Err(format!("SetClipboardData({format}) failed: {}", io::Error::last_os_error()));
    }
    Ok(())
}

fn register_format(name: &str) -> u32 {
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
}

pub fn sequence_number() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

pub fn snapshot(owner: HWND) -> Result<Snapshot, String> {
    let _open = Open::new(owner)?;
    let mut items = Vec::new();
    let mut format = 0;
    loop {
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        if is_non_memory_format(format) {
            continue;
        }
        unsafe {
            let h = GetClipboardData(format);
            if h.is_null() {
                continue;
            }
            let size = GlobalSize(h);
            let p = GlobalLock(h) as *const u8;
            if size == 0 || p.is_null() {
                continue;
            }
            items.push((format, std::slice::from_raw_parts(p, size).to_vec()));
            GlobalUnlock(h);
        }
    }
    Ok(Snapshot { items })
}

/// Replace the clipboard with `text`. Returns the clipboard sequence number afterwards,
/// so a later restore can tell whether anyone else has changed the clipboard since.
pub fn write_text(owner: HWND, text: &str) -> Result<u32, String> {
    {
        let _open = Open::new(owner)?;
        if unsafe { EmptyClipboard() } == 0 {
            return Err(format!("EmptyClipboard failed: {}", io::Error::last_os_error()));
        }
        let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        let bytes: Vec<u8> = wide.iter().flat_map(|c| c.to_le_bytes()).collect();
        set_format(CF_UNICODETEXT, &bytes)?;
        // Keep dictated text out of Win+V history and cloud clipboard sync (best effort).
        let no: [u8; 4] = 0u32.to_le_bytes();
        let _ = set_format(register_format("CanIncludeInClipboardHistory"), &no);
        let _ = set_format(register_format("CanUploadToCloudClipboard"), &no);
    }
    Ok(sequence_number())
}

const CF_HDROP: u32 = 15;
const CF_BITMAP: u32 = 2;
const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;

/// Asks Windows to tell our window (WM_CLIPBOARDUPDATE) whenever anything is copied or cut.
pub fn listen(owner: HWND) -> bool {
    unsafe { AddClipboardFormatListener(owner) != 0 }
}

/// What a clipboard change holds, for Updraft's Clipboard page. Only formats and file paths: the text and images
/// themselves are read by the app, and only when it keeps the item.
pub struct Change {
    pub sequence: u32,
    /// Updraft's own helper wrote it (a dictation paste, or putting the clipboard back after one).
    pub own: bool,
    /// The copying app asked clipboard managers not to keep it (password managers do), or it's marked private.
    pub private: bool,
    pub text: bool,
    pub image: bool,
    pub files: Vec<String>,
    /// The window that owns the clipboard now (normally the app that copied).
    pub owner: HWND,
}

fn read_global(format: u32) -> Option<Vec<u8>> {
    unsafe {
        let h = GetClipboardData(format);
        if h.is_null() {
            return None;
        }
        let size = GlobalSize(h);
        let p = GlobalLock(h) as *const u8;
        if p.is_null() || size == 0 {
            return None;
        }
        let bytes = std::slice::from_raw_parts(p, size).to_vec();
        GlobalUnlock(h);
        Some(bytes)
    }
}

/// The paths in a CF_HDROP (DROPFILES header, then NUL-separated UTF-16 paths ending in a double NUL).
fn parse_hdrop(bytes: &[u8]) -> Vec<String> {
    if bytes.len() < 20 {
        return vec![];
    }
    let offset = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let wide = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) != 0;
    if !wide || offset >= bytes.len() {
        return vec![];
    }
    let units: Vec<u16> = bytes[offset..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    units.split(|&u| u == 0).take_while(|s| !s.is_empty()).map(String::from_utf16_lossy).take(500).collect()
}

pub fn describe(owner: HWND) -> Result<Change, String> {
    let sequence = sequence_number();
    let clip_owner = unsafe { GetClipboardOwner() };
    if !clip_owner.is_null() && clip_owner == owner {
        return Ok(Change { sequence, own: true, private: false, text: false, image: false, files: vec![], owner: clip_owner });
    }
    let _open = Open::new(owner)?;
    let exclude = register_format("ExcludeClipboardContentFromMonitorProcessing");
    let viewer_ignore = register_format("Clipboard Viewer Ignore");
    let history = register_format("CanIncludeInClipboardHistory");
    let png = register_format("PNG");
    let mut change = Change { sequence, own: false, private: false, text: false, image: false, files: vec![], owner: clip_owner };
    let mut format = 0;
    loop {
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        if format == exclude || format == viewer_ignore {
            change.private = true;
        } else if format == history {
            // "Don't keep this in clipboard history" (a DWORD 0).
            if read_global(history).map(|b| b.len() >= 4 && b[..4] == [0, 0, 0, 0]).unwrap_or(false) {
                change.private = true;
            }
        } else if format == CF_UNICODETEXT {
            change.text = true;
        } else if format == CF_DIB || format == CF_DIBV5 || format == CF_BITMAP || format == png {
            change.image = true;
        } else if format == CF_HDROP {
            change.files = read_global(CF_HDROP).map(|b| parse_hdrop(&b)).unwrap_or_default();
        }
    }
    Ok(change)
}

/// Puts files on the clipboard, as Explorer's Copy does (CF_HDROP with "copy" as the drop effect).
pub fn write_files(owner: HWND, paths: &[String]) -> Result<u32, String> {
    let mut bytes: Vec<u8> = Vec::new();
    bytes.extend_from_slice(&20u32.to_le_bytes()); // pFiles: the paths start after this 20-byte header
    bytes.extend_from_slice(&[0u8; 12]); // pt (x, y) and fNC
    bytes.extend_from_slice(&1u32.to_le_bytes()); // fWide
    for p in paths {
        for u in p.encode_utf16().chain(Some(0)) {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
    }
    bytes.extend_from_slice(&[0, 0]);
    {
        let _open = Open::new(owner)?;
        if unsafe { EmptyClipboard() } == 0 {
            return Err(format!("EmptyClipboard failed: {}", io::Error::last_os_error()));
        }
        set_format(CF_HDROP, &bytes)?;
        let _ = set_format(register_format("Preferred DropEffect"), &1u32.to_le_bytes());
    }
    Ok(sequence_number())
}

/// Put the snapshot back, unless the clipboard changed since `expected_sequence`
/// (the user or another app copied something new; don't clobber it).
pub fn restore(owner: HWND, snapshot: &Snapshot, expected_sequence: u32) -> Result<bool, String> {
    if sequence_number() != expected_sequence {
        return Ok(false);
    }
    let _open = Open::new(owner)?;
    if unsafe { EmptyClipboard() } == 0 {
        return Err(format!("EmptyClipboard failed: {}", io::Error::last_os_error()));
    }
    for (format, bytes) in &snapshot.items {
        // Synthesized formats (e.g. CF_TEXT from CF_UNICODETEXT) may be rejected; that's fine.
        let _ = set_format(*format, bytes);
    }
    Ok(true)
}
