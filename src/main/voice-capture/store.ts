// Voice Capture files. Everything lives in ~/.updraft/capture/ (outside the app data folder, next to the
// speech models), in the same layout the training scripts in training/ read:
//   clips/<YYYY-MM-DD>/<id>.wav   16 kHz mono 16-bit, the owner's voice only
//   index.jsonl                   one line per kept clip
//   enrollment.json               the voice print (numbers only, no audio); shared with training/capture/
//   config.json                   on/off, strictness, size cap
//   models/                       the speaker model
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_VOICE_CAPTURE, STRICTNESS, type Strictness, type VoiceCaptureConfig } from '../../shared/voice-capture';
import { dotMove, dotPiece, followMove } from '../folder-rule';
import type { Enrollment } from '../../shared/voiceprint';
import { writeFileAtomic } from '../fs-atomic';
import { encodeWav } from '../wav';

export const SPEAKER_MODEL = {
  file: 'wespeaker_en_voxceleb_CAM++.onnx',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++.onnx',
  sha256: 'c46fad10b5f81e1aa4a60c162714208577093655076c5450f8c469e522ec54ef',
  bytes: 29_292_684,
} as const;

/** How the voice print is made. Training scripts check it, so a print from another method is never mixed in. */
export const VOICEPRINT_METHOD = 'campp-fbank-cmn-v1';

export interface IndexRow {
  id: string;
  path: string;
  seconds: number;
  mic: string;
  place: string;
  started_at: string;
  speaker_score: number;
}

export class CaptureStore {
  constructor(readonly root = dotPiece('capture')) {}

  get clipsDir(): string {
    return path.join(this.root, 'clips');
  }
  get modelPath(): string {
    return path.join(this.root, 'models', SPEAKER_MODEL.file);
  }
  get indexPath(): string {
    return this.indexFile;
  }
  private get indexFile(): string {
    return path.join(this.root, 'index.jsonl');
  }
  private get enrollFile(): string {
    return path.join(this.root, 'enrollment.json');
  }
  private get configFile(): string {
    return path.join(this.root, 'config.json');
  }

  modelInstalled(): boolean {
    try {
      return statSync(this.modelPath).size === SPEAKER_MODEL.bytes;
    } catch {
      return false;
    }
  }

  config(): VoiceCaptureConfig {
    try {
      const raw = JSON.parse(readFileSync(this.configFile, 'utf8')) as Partial<VoiceCaptureConfig>;
      return {
        enabled: raw.enabled === true,
        strictness: raw.strictness && raw.strictness in STRICTNESS ? (raw.strictness as Strictness) : DEFAULT_VOICE_CAPTURE.strictness,
        maxGb: typeof raw.maxGb === 'number' && raw.maxGb > 0 ? raw.maxGb : DEFAULT_VOICE_CAPTURE.maxGb,
      };
    } catch {
      return { ...DEFAULT_VOICE_CAPTURE };
    }
  }

  saveConfig(c: VoiceCaptureConfig): void {
    mkdirSync(this.root, { recursive: true });
    writeFileAtomic(this.configFile, JSON.stringify(c, null, 1));
  }

  /** The saved voice print, or null (also null for a print made a different way, e.g. by an old training script). */
  enrollment(): Enrollment | null {
    try {
      const e = JSON.parse(readFileSync(this.enrollFile, 'utf8')) as Enrollment & { method?: string };
      if (e.method !== VOICEPRINT_METHOD || !Array.isArray(e.embedding) || e.embedding.length === 0) return null;
      return e;
    } catch {
      return null;
    }
  }

  saveEnrollment(e: Enrollment): void {
    mkdirSync(this.root, { recursive: true });
    writeFileAtomic(this.enrollFile, JSON.stringify({ ...e, method: VOICEPRINT_METHOD }));
  }

  /** Removes the voice print (asked for on the page; clips stay). */
  forgetEnrollment(): void {
    rmSync(this.enrollFile, { force: true });
  }

  /** Writes a kept clip and its index line. */
  saveClip(pcm: Int16Array, info: { at: Date; mic: string; place: string; score: number }): IndexRow {
    const day = localDay(info.at);
    const id = `${day.replace(/-/g, '')}-${pad(info.at.getHours())}${pad(info.at.getMinutes())}${pad(info.at.getSeconds())}-${String(info.at.getMilliseconds()).padStart(3, '0')}`;
    const dir = path.join(this.clipsDir, day);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.wav`);
    writeFileSync(file, encodeWav(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), 16_000));
    const row: IndexRow = {
      id,
      path: file,
      seconds: Math.round((pcm.length / 16_000) * 100) / 100,
      mic: info.mic,
      place: info.place,
      started_at: localIso(info.at),
      speaker_score: Math.round(info.score * 1000) / 1000,
    };
    appendFileSync(this.indexFile, `${JSON.stringify(row)}\n`);
    return row;
  }

  rows(): IndexRow[] {
    if (!existsSync(this.indexFile)) return [];
    const out: IndexRow[] = [];
    for (const line of readFileSync(this.indexFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as IndexRow;
        // Clips saved before ~/.wisper-clone became ~/.updraft keep their old full path in the index.
        out.push({ ...row, path: followMove(row.path, [dotMove()]) });
      } catch {
        // a half-written last line after a crash; skip it
      }
    }
    return out;
  }

  /** Deletes every clip and the index (asked for on the page). The voice print and the model stay. */
  deleteClips(): void {
    rmSync(this.clipsDir, { recursive: true, force: true });
    rmSync(this.indexFile, { force: true });
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

export function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localIso(d: Date): string {
  return `${localDay(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
