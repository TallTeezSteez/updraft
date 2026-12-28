// Picks live dictation's engine for this PC (see engines.ts for the order). Pure apart from what it's given.
import { keepsUp, nemotronLanguage, type LiveEngine, type ReadyInfo } from './engines';

/** Which Nemotron to start: the English one (no `multi`) or Nemotron 3.5 multilingual in one language. */
export interface MultiChoice {
  modelDir: string;
  /** Nemotron 3.5's language code ("es", "ja-JP", "auto", ...). */
  language: string;
}

export interface ChooseDeps {
  /**
   * The spoken language setting. The English Nemotron only understands English; for any other language Nemotron 3.5
   * multilingual is used when `otherLanguages` is on and it's installed, otherwise Whisper pieces.
   */
  language?(): string;
  /** Setting livePreviewOtherLanguages (off by default): Nemotron 3.5 for languages other than English. */
  otherLanguages?(): boolean;
  /** Nemotron 3.5 multilingual's model folder, or null if it isn't installed. */
  multiModelDir?(): string | null;
  hasNvidiaGpu(): boolean;
  /** The live-engine program, or null if it isn't built/installed. */
  exe(): string | null;
  /** Nemotron's model folder, or null if it isn't installed. */
  modelDir(): string | null;
  /** NVIDIA's runtime DLLs for the GPU build, or null if they aren't installed. */
  cudaDir(): string | null;
  /** Starts Nemotron; resolves once its self-test is done. Must clean up after itself if it fails. */
  startNemotron(provider: 'cuda' | 'cpu', cudaDir: string | null, multi?: MultiChoice): Promise<{ engine: LiveEngine; info: ReadyInfo }>;
  startPieces(): Promise<LiveEngine>;
}

export interface Choice {
  engine: LiveEngine;
  /** Why this one, for Settings and the log. */
  why: string;
  info?: ReadyInfo;
}

const short = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 160);

export async function chooseEngine(deps: ChooseDeps): Promise<Choice> {
  const reasons: string[] = [];
  const exe = deps.exe();
  const language = deps.language?.() ?? 'en';
  if (language !== 'en') {
    const multi = deps.otherLanguages?.() ? deps.multiModelDir?.() ?? null : null;
    const code = nemotronLanguage(language);
    if (!deps.otherLanguages?.()) reasons.push(`Nemotron only understands English and the language is set to "${language}"`);
    else if (!code) reasons.push(`Nemotron 3.5 doesn't know the language "${language}"`);
    else if (!exe || !multi) {
      reasons.push(!exe ? 'the Nemotron engine is not built' : 'Nemotron 3.5 is not installed (download Live Preview, other languages, on the Speech Models page)');
    } else {
      const choice = await tryNemotron(deps, reasons, { modelDir: multi, language: code });
      if (choice) return choice;
    }
  } else if (!exe || !deps.modelDir()) {
    reasons.push(!exe ? 'the Nemotron engine is not built' : 'the Nemotron model is not installed (download Live Preview on the Speech Models page)');
  } else {
    const choice = await tryNemotron(deps, reasons);
    if (choice) return choice;
  }
  const engine = await deps.startPieces();
  return { engine, why: `${reasons.join('; ')}: using overlapping Whisper pieces` };
}

/** Nemotron on the GPU, then on the CPU if it keeps up; null (with the reasons added) when neither works. */
async function tryNemotron(deps: ChooseDeps, reasons: string[], multi?: MultiChoice): Promise<Choice | null> {
  // The English model is started exactly as before (no third argument).
  const start = (provider: 'cuda' | 'cpu', cudaDir: string | null) => (multi ? deps.startNemotron(provider, cudaDir, multi) : deps.startNemotron(provider, cudaDir));
  const name = multi ? 'Nemotron 3.5' : 'Nemotron';
  if (deps.hasNvidiaGpu()) {
    const cuda = deps.cudaDir();
    if (!cuda) reasons.push("NVIDIA's runtime for the GPU is not installed (download the NVIDIA speed files on the Speech Models page)");
    else {
      try {
        const { engine, info } = await start('cuda', cuda);
        return { engine, info, why: `${multi ? `${name} (${multi.language}), ` : ''}NVIDIA GPU: ${Math.round(info.computeMs)} ms per ${info.chunkMs} ms of speech` };
      } catch (err) {
        reasons.push(`the GPU didn't start (${short(err)})`);
      }
    }
  } else reasons.push('no NVIDIA GPU');
  try {
    const { engine, info } = await start('cpu', null);
    if (keepsUp(info)) return { engine, info, why: `${reasons.join('; ')}; the CPU keeps up${multi ? ` with ${name} (${multi.language})` : ''} (${Math.round(info.computeMs)} ms per ${info.chunkMs} ms of speech)` };
    await engine.close();
    reasons.push(`the CPU is too slow for ${name} (${Math.round(info.computeMs)} ms, up to ${Math.round(info.computeMaxMs)} ms, per ${info.chunkMs} ms of speech)`);
  } catch (err) {
    reasons.push(`${name} didn't start on the CPU (${short(err)})`);
  }
  return null;
}
