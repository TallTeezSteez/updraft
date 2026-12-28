// live-engine: the live dictation preview. Streams microphone audio through NVIDIA Nemotron Speech Streaming
// (cache-aware FastConformer RNNT, 560 ms chunks) with ONNX Runtime via parakeet-rs, on CUDA or the CPU.
//
//   live-engine --model <dir> [--provider cuda|cpu] [--threads N] [--lang <code>]
//
// The model dir holds encoder.onnx (+ encoder.onnx.data), decoder_joint.onnx and tokenizer.model. That is the English
// model, or Nemotron 3.5 multilingual (found by parakeet-rs from the graph); --lang sets the multilingual model's
// language ("es", "ja-JP", "auto", ...) and is refused for the English one.
// Newline-delimited JSON on stdin/stdout, one session at a time:
//   in:  {"type":"start"}  {"type":"audio","pcm":"<base64 16 kHz mono 16-bit LE>"}  {"type":"stop"}  {"type":"cancel"}
//   out: {"type":"ready",...}  {"type":"text","text":"...","heardMs":N}  {"type":"final","text":"..."}  {"type":"error",...}
// Nothing is written to disk and no audio or text is logged. Only the parent process talks to it.
//
// With --diarize it instead labels the speakers of one finished meeting track (see diarize_main) and exits.
// With --final it is the final-text engine instead (Fluid Speech Pro / Parakeet TDT, see final_main) and stays running.
use base64::Engine as _;
#[cfg(windows)]
use parakeet_rs::ExecutionProvider;
use parakeet_rs::{ExecutionConfig, Nemotron, NemotronMode, ParakeetTDT, Transcriber};
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, Write};
use std::time::Instant;

const SAMPLE_RATE: usize = 16_000;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Command {
    Start,
    Audio { pcm: String },
    Stop,
    Cancel,
}

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn send(v: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

/// ONNX Runtime settings shared by the live preview and the final-text engine: CUDA or CPU, no busy-waiting.
fn exec_config(provider: &str, threads: usize) -> Result<ExecutionConfig, String> {
    let env = parakeet_rs::ort::init().build().map_err(|e| e.to_string())?;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cfg = ExecutionConfig::new().with_environment(env).with_intra_threads(threads);
    #[cfg(windows)]
    if provider == "cuda" {
        cfg = cfg.with_execution_provider(ExecutionProvider::Cuda);
    }
    #[cfg(not(windows))]
    let _ = provider;
    Ok(cfg.with_custom_configure(move |b| {
        // Worker threads sleep between chunks instead of busy-waiting (far less CPU while you talk).
        b.with_intra_op_spinning(false)
            .map_err(parakeet_rs::ort::Error::<()>::from)?
            .with_inter_op_spinning(false)
            .map_err(parakeet_rs::ort::Error::<()>::from)
    }))
}

/// parakeet-rs falls back to the CPU quietly when CUDA can't load (e.g. NVIDIA's DLLs are missing). Here that's
/// an error, so the app knows and picks the right engine: the CUDA provider must actually be loaded.
fn require_cuda_loaded(provider: &str) -> Result<(), String> {
    if provider == "cuda" && !module_loaded("onnxruntime_providers_cuda.dll") {
        return Err("the CUDA provider didn't load (NVIDIA's CUDA 13 / cuDNN 9 runtime DLLs not found)".into());
    }
    Ok(())
}

fn load(model: &str, provider: &str, threads: usize, lang: Option<&str>) -> Result<Nemotron, String> {
    let cfg = exec_config(provider, threads)?;
    let mut model = Nemotron::from_pretrained(model, Some(cfg)).map_err(|e| e.to_string())?;
    require_cuda_loaded(provider)?;
    // Without --lang, exactly as before. With it, only the multilingual model takes it (reset() keeps it).
    if let Some(lang) = lang {
        if model.mode() != NemotronMode::Multilingual {
            return Err("--lang needs the multilingual Nemotron 3.5 model; this one is English only".into());
        }
        model.set_target_lang(lang).map_err(|e| e.to_string())?;
    }
    Ok(model)
}

/// 16-bit little-endian mono PCM, base64, to samples in -1..1.
fn decode_pcm(b64: &str) -> Result<Vec<f32>, String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
    Ok(bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect())
}

/// How strongly Dictionary words are boosted: parakeet-rs suggests 1.5 for up to about 100 phrases, 1.0 for ~1000.
fn hotword_alpha(count: usize) -> f32 {
    if count <= 100 { 1.5 } else { 1.0 }
}

/// The Dictionary words worth boosting: trimmed, no blanks, no repeats (casing doesn't matter to the boost).
fn clean_hotwords(words: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for w in words {
        let w = w.trim();
        if !w.is_empty() && !out.iter().any(|o| o.to_lowercase() == w.to_lowercase()) {
            out.push(w.to_string());
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum FinalCommand {
    Transcribe {
        id: String,
        pcm: String,
        #[serde(default)]
        hotwords: Vec<String>,
    },
}

/// The final-text engine: what's pasted, when Settings › Speaking › Speech engine is Fluid Speech Pro.
///   live-engine --final --model <dir> [--provider cuda|cpu] [--threads N]
/// The model dir holds the onnx-asr TDT layout parakeet-rs loads: encoder-model(.int8).onnx (+ .data),
/// decoder_joint-model(.int8).onnx (+ .data) and vocab.txt. It stays running; newline JSON on stdin/stdout:
///   in:  {"type":"transcribe","id":"..","pcm":"<base64 16 kHz mono 16-bit LE>","hotwords":["..."]}
///   out: {"type":"ready",...}  {"type":"result","id":"..","text":"..","ms":N}  {"type":"error","id":..,"stage":..,"message":..}
/// Requests are answered one at a time, in order. The boost list is rebuilt only when it changes.
/// Nothing is written to disk and no audio or text is logged.
fn final_main() {
    let model_dir = arg("--model").unwrap_or_default();
    let provider = arg("--provider").unwrap_or_else(|| "cpu".into());
    let threads: usize = arg("--threads").and_then(|t| t.parse().ok()).unwrap_or(4);
    let started = Instant::now();
    let loaded = (|| -> Result<ParakeetTDT, String> {
        let cfg = exec_config(&provider, threads)?;
        let model = ParakeetTDT::from_pretrained(&model_dir, Some(cfg)).map_err(|e| e.to_string())?;
        require_cuda_loaded(&provider)?;
        Ok(model)
    })();
    let mut model = match loaded {
        Ok(m) => m,
        Err(e) => {
            send(json!({ "type": "error", "stage": "load", "message": e }));
            std::process::exit(2);
        }
    };
    let load_ms = started.elapsed().as_millis() as u64;
    // The first run sets up the GPU kernels; do it now instead of on the first dictation.
    let warm = Instant::now();
    if let Err(e) = model.transcribe_samples(vec![0.0; SAMPLE_RATE], SAMPLE_RATE as u32, 1, None) {
        send(json!({ "type": "error", "stage": "warmup", "message": e.to_string() }));
        std::process::exit(3);
    }
    send(json!({
        "type": "ready", "mode": "final", "provider": provider, "threads": threads, "loadMs": load_ms,
        "warmMs": warm.elapsed().as_millis() as u64,
    }));

    let mut boosted: Vec<String> = Vec::new();
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let FinalCommand::Transcribe { id, pcm, hotwords } = match serde_json::from_str(&line) {
            Ok(c) => c,
            Err(e) => {
                send(json!({ "type": "error", "stage": "input", "message": e.to_string() }));
                continue;
            }
        };
        let words = clean_hotwords(&hotwords);
        if words != boosted {
            let refs: Vec<&str> = words.iter().map(|w| w.as_str()).collect();
            model.set_hotwords(&refs, hotword_alpha(refs.len()));
            boosted = words;
        }
        let t = Instant::now();
        let result = decode_pcm(&pcm).and_then(|audio| {
            if audio.is_empty() {
                return Ok(String::new());
            }
            model.transcribe_samples(audio, SAMPLE_RATE as u32, 1, None).map(|r| r.text).map_err(|e| e.to_string())
        });
        match result {
            Ok(text) => send(json!({ "type": "result", "id": id, "text": text.trim(), "ms": t.elapsed().as_millis() as u64 })),
            Err(e) => send(json!({ "type": "error", "id": id, "stage": "transcribe", "message": e })),
        }
    }
}

#[cfg(not(windows))]
fn module_loaded(_name: &str) -> bool {
    false // CUDA is never built in here; asking for it reports that it didn't load.
}

#[cfg(windows)]
fn module_loaded(name: &str) -> bool {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: a NUL-terminated UTF-16 string; GetModuleHandleW only reads it.
    unsafe { !GetModuleHandleW(wide.as_ptr()).is_null() }
}

/// Times a few chunks of faint noise, so the app can tell whether this machine keeps up in real time.
fn self_test(model: &mut Nemotron) -> Result<(f64, f64), String> {
    let n = model.chunk_samples();
    let mut seed = 12345u32;
    let mut noise = || {
        seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        ((seed >> 16) as f32 / 32768.0 - 1.0) * 0.003
    };
    let chunk: Vec<f32> = (0..n).map(|_| noise()).collect();
    let mut times = vec![];
    for i in 0..8 {
        let t = Instant::now();
        model.transcribe_chunk(&chunk).map_err(|e| e.to_string())?;
        if i >= 2 {
            times.push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    model.reset();
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Ok((times[times.len() / 2], *times.last().unwrap()))
}

/// Speaker separation for one track of a finished meeting, with NVIDIA Nemotron-3 Diarization (Sortformer v3):
///   live-engine --diarize --model <nemotron3_diar_v3.onnx> [--provider cuda|cpu] [--threads N] [--rate 16000]
/// stdin: the track's audio, mono 16-bit little-endian PCM at --rate, until end of input.
/// stdout, one JSON line: {"type":"speakers","segments":[{"start":s,"end":s,"speaker":n}],"provider":..,"ms":..}
///   or {"type":"error","stage":..,"message":..}.
/// Only time ranges and speaker numbers (numbered by first appearance) come back. No voice fingerprints or
/// embeddings are returned or kept, nothing is written to disk, and nothing is logged.
fn diarize_main() {
    use parakeet_rs::sortformer::{DiarizationConfig, Sortformer, StreamingProfile};
    use std::io::Read;
    let model = arg("--model").unwrap_or_default();
    let provider = arg("--provider").unwrap_or_else(|| "cpu".into());
    let threads: usize = arg("--threads").and_then(|t| t.parse().ok()).unwrap_or(4);
    let rate: usize = arg("--rate").and_then(|t| t.parse().ok()).unwrap_or(SAMPLE_RATE);
    let fail = |stage: &str, message: String| {
        send(json!({ "type": "error", "stage": stage, "message": message }));
        std::process::exit(2);
    };
    let mut bytes = Vec::new();
    if let Err(e) = std::io::stdin().lock().read_to_end(&mut bytes) {
        fail("input", e.to_string());
    }
    let pcm: Vec<f32> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    drop(bytes);
    let audio = resample(&pcm, rate, SAMPLE_RATE);
    drop(pcm);
    let started = Instant::now();
    let result = (|| -> Result<Vec<serde_json::Value>, String> {
        let env = parakeet_rs::ort::init().build().map_err(|e| e.to_string())?;
        let mut cfg = ExecutionConfig::new().with_environment(env).with_intra_threads(threads);
        let cuda = provider == "cuda";
        #[cfg(windows)]
        if cuda {
            cfg = cfg.with_execution_provider(ExecutionProvider::Cuda);
        }
        let mut d = Sortformer::with_config(&model, Some(cfg), DiarizationConfig::default()).map_err(|e| e.to_string())?;
        if cuda && !module_loaded("onnxruntime_providers_cuda.dll") {
            return Err("the CUDA provider didn't load (NVIDIA's CUDA 13 / cuDNN 9 runtime DLLs not found)".into());
        }
        d.set_profile(StreamingProfile::offline()).map_err(|e| e.to_string())?;
        if audio.len() < SAMPLE_RATE {
            return Ok(vec![]);
        }
        let segments = d.diarize(audio, SAMPLE_RATE as u32, 1).map_err(|e| e.to_string())?;
        Ok(segments
            .iter()
            .map(|s| json!({ "start": s.start as f64 / SAMPLE_RATE as f64, "end": s.end as f64 / SAMPLE_RATE as f64, "speaker": s.speaker_id }))
            .collect())
    })();
    match result {
        Ok(segments) => send(json!({ "type": "speakers", "segments": segments, "provider": provider, "ms": started.elapsed().as_millis() as u64 })),
        Err(e) => fail("diarize", e),
    }
}

/// Linear resampling (only used when a meeting wasn't recorded at 16 kHz).
fn resample(input: &[f32], from: usize, to: usize) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let n = (input.len() as u64 * to as u64 / from as u64) as usize;
    (0..n)
        .map(|i| {
            let pos = i as f64 * from as f64 / to as f64;
            let j = pos as usize;
            let f = (pos - j as f64) as f32;
            let a = input[j.min(input.len() - 1)];
            let b = input[(j + 1).min(input.len() - 1)];
            a + (b - a) * f
        })
        .collect()
}

fn main() {
    if std::env::args().any(|a| a == "--diarize") {
        return diarize_main();
    }
    if std::env::args().any(|a| a == "--final") {
        return final_main();
    }
    let model_dir = arg("--model").unwrap_or_default();
    let provider = arg("--provider").unwrap_or_else(|| "cpu".into());
    let threads: usize = arg("--threads").and_then(|t| t.parse().ok()).unwrap_or(2);
    let lang = arg("--lang");
    let started = Instant::now();
    let mut model = match load(&model_dir, &provider, threads, lang.as_deref()) {
        Ok(m) => m,
        Err(e) => {
            send(json!({ "type": "error", "stage": "load", "message": e }));
            std::process::exit(2);
        }
    };
    let load_ms = started.elapsed().as_millis() as u64;
    let (p50, max) = match self_test(&mut model) {
        Ok(t) => t,
        Err(e) => {
            send(json!({ "type": "error", "stage": "selftest", "message": e }));
            std::process::exit(3);
        }
    };
    let chunk = model.chunk_samples();
    let mut ready = json!({
        "type": "ready", "provider": provider, "threads": threads, "loadMs": load_ms,
        "chunkMs": chunk * 1000 / SAMPLE_RATE, "computeMs": p50, "computeMaxMs": max,
    });
    if let Some(lang) = &lang {
        ready["lang"] = json!(lang);
    }
    send(ready);

    let mut active = false;
    let mut pending: Vec<f32> = Vec::new();
    let mut heard = 0usize;
    let mut last = String::new();
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let cmd: Command = match serde_json::from_str(&line) {
            Ok(c) => c,
            Err(e) => {
                send(json!({ "type": "error", "stage": "input", "message": e.to_string() }));
                continue;
            }
        };
        let result: Result<(), String> = (|| {
            match cmd {
                Command::Start => {
                    model.reset();
                    pending.clear();
                    heard = 0;
                    last.clear();
                    active = true;
                }
                Command::Cancel => {
                    active = false;
                    pending.clear();
                }
                Command::Audio { pcm } => {
                    if !active {
                        return Ok(());
                    }
                    let bytes = base64::engine::general_purpose::STANDARD.decode(pcm).map_err(|e| e.to_string())?;
                    pending.extend(bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0));
                    while pending.len() >= chunk {
                        let c: Vec<f32> = pending.drain(..chunk).collect();
                        model.transcribe_chunk(&c).map_err(|e| e.to_string())?;
                        heard += chunk;
                        let text = model.get_transcript();
                        if text != last {
                            last = text.clone();
                            send(json!({ "type": "text", "text": text.trim(), "heardMs": heard * 1000 / SAMPLE_RATE }));
                        }
                    }
                }
                Command::Stop => {
                    if !active {
                        return Ok(());
                    }
                    active = false;
                    // The last partial chunk padded with silence, then silence to flush the model's look-ahead.
                    pending.resize(chunk, 0.0);
                    model.transcribe_chunk(&pending).map_err(|e| e.to_string())?;
                    for _ in 0..2 {
                        model.transcribe_chunk(&vec![0.0; chunk]).map_err(|e| e.to_string())?;
                    }
                    pending.clear();
                    send(json!({ "type": "final", "text": model.get_transcript().trim() }));
                }
            }
            Ok(())
        })();
        if let Err(e) = result {
            active = false;
            pending.clear();
            send(json!({ "type": "error", "stage": "stream", "message": e }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_transcribe_request_parses_with_and_without_hotwords() {
        let FinalCommand::Transcribe { id, pcm, hotwords } =
            serde_json::from_str(r#"{"type":"transcribe","id":"7","pcm":"AAA=","hotwords":["Updraft"]}"#).unwrap();
        assert_eq!((id.as_str(), pcm.as_str(), hotwords), ("7", "AAA=", vec!["Updraft".to_string()]));
        let FinalCommand::Transcribe { hotwords, .. } = serde_json::from_str(r#"{"type":"transcribe","id":"8","pcm":""}"#).unwrap();
        assert!(hotwords.is_empty());
        assert!(serde_json::from_str::<FinalCommand>(r#"{"type":"start"}"#).is_err());
    }

    #[test]
    fn pcm_decodes_to_samples() {
        let b64 = base64::engine::general_purpose::STANDARD.encode([0x00u8, 0x40, 0x00, 0xC0, 0x01]);
        assert_eq!(decode_pcm(&b64).unwrap(), vec![0.5, -0.5]);
        assert!(decode_pcm("not base64!").is_err());
    }

    #[test]
    fn hotwords_are_cleaned_and_the_boost_eases_off_for_long_lists() {
        let words = ["  Updraft ", "", "updraft", "Nemotron"].map(String::from).to_vec();
        assert_eq!(clean_hotwords(&words), vec!["Updraft".to_string(), "Nemotron".to_string()]);
        assert_eq!(hotword_alpha(3), 1.5);
        assert_eq!(hotword_alpha(500), 1.0);
    }
}
