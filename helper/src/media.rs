//! "Pause music and videos while I dictate" (setting pauseMediaWhileDictating, off by default).
//!
//! Uses Windows' media sessions (the ones the volume flyout shows: Spotify, browsers, the Media Player app...).
//! Each dictation has its own id from the app:
//! - `mediaPause {id}` (key down): pause every session that is Playing, and remember exactly those sessions under id.
//! - `mediaStop {id}` (key up): from now on, don't pause anything more for id. Marked straight away on the reader
//!   thread, so a pause still waiting on a slow Windows query never pauses after you let go.
//! - `mediaResume {ids}` (text pasted, or the dictation cancelled or failed): play again only the sessions this
//!   helper paused for those ids, and only if they're still paused (you may have pressed play yourself).
//!
//! Everything runs on one media thread, in order, so it never holds up the keyboard hook, the paste or the reader.
//! The app never waits for these; the replies are for the log only.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::json;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session, GlobalSystemMediaTransportControlsSessionManager as Manager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};

pub enum MediaJob {
    Pause(String),
    Resume(Vec<String>),
}

/// The media thread's handle: send jobs, and mark ids whose key is already up.
#[derive(Clone)]
pub struct Media {
    jobs: Sender<MediaJob>,
    stopped: Arc<Mutex<HashSet<String>>>,
}

impl Media {
    pub fn start(emit: fn(serde_json::Value)) -> Media {
        let (jobs, rx) = mpsc::channel::<MediaJob>();
        let stopped: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let seen = stopped.clone();
        thread::spawn(move || {
            let mut manager: Option<Manager> = None;
            let mut paused: HashMap<String, Vec<Session>> = HashMap::new();
            for job in rx {
                match job {
                    MediaJob::Pause(id) => {
                        let count = pause_playing(&mut manager, &id, &seen, &mut paused, emit);
                        emit(json!({ "type": "mediaPaused", "id": id, "count": count }));
                    }
                    MediaJob::Resume(ids) => {
                        let mut count = 0;
                        for id in &ids {
                            for session in paused.remove(id).unwrap_or_default() {
                                if status(&session) == Some(Status::Paused) && play(&session) {
                                    count += 1;
                                }
                            }
                            seen.lock().map(|mut s| s.remove(id)).ok();
                        }
                        emit(json!({ "type": "mediaResumed", "ids": ids, "count": count }));
                    }
                }
            }
        });
        Media { jobs, stopped }
    }

    pub fn pause(&self, id: String) {
        let _ = self.jobs.send(MediaJob::Pause(id));
    }

    /// Key up: no more pausing for this id (takes effect at once, even while a pause is still running).
    pub fn stop(&self, id: String) {
        if let Ok(mut s) = self.stopped.lock() {
            s.insert(id);
        }
    }

    pub fn resume(&self, ids: Vec<String>) {
        for id in &ids {
            self.stop(id.clone());
        }
        let _ = self.jobs.send(MediaJob::Resume(ids));
    }
}

fn is_stopped(stopped: &Arc<Mutex<HashSet<String>>>, id: &str) -> bool {
    stopped.lock().map(|s| s.contains(id)).unwrap_or(true)
}

fn status(session: &Session) -> Option<Status> {
    session.GetPlaybackInfo().and_then(|info| info.PlaybackStatus()).ok()
}

fn play(session: &Session) -> bool {
    session.TryPlayAsync().and_then(|op| op.join()).unwrap_or(false)
}

/// Pauses what's playing, unless the key is already up. Returns how many sessions it paused.
fn pause_playing(
    manager: &mut Option<Manager>,
    id: &str,
    stopped: &Arc<Mutex<HashSet<String>>>,
    paused: &mut HashMap<String, Vec<Session>>,
    emit: fn(serde_json::Value),
) -> usize {
    if is_stopped(stopped, id) {
        return 0;
    }
    if manager.is_none() {
        match Manager::RequestAsync().and_then(|op| op.join()) {
            Ok(m) => *manager = Some(m),
            Err(e) => {
                emit(json!({ "type": "log", "level": "warn", "message": format!("media sessions unavailable: {e}") }));
                return 0;
            }
        }
    }
    let Some(m) = manager.as_ref() else { return 0 };
    let sessions = match m.GetSessions() {
        Ok(s) => s,
        Err(e) => {
            emit(json!({ "type": "log", "level": "warn", "message": format!("media sessions not listed: {e}") }));
            return 0;
        }
    };
    let mut mine = Vec::new();
    for session in &sessions {
        // Checked before each pause: a slow list must never pause after the key is up.
        if is_stopped(stopped, id) {
            break;
        }
        if status(&session) != Some(Status::Playing) {
            continue;
        }
        if session.TryPauseAsync().and_then(|op| op.join()).unwrap_or(false) {
            mine.push(session);
        }
    }
    let count = mine.len();
    if count > 0 {
        paused.insert(id.to_string(), mine);
    }
    count
}
