// Everything the Speech Models page can download, each file pinned to its SHA-256. Paths are relative to one of two folders
// outside the app: `whisper` (the speech engine's) and `live` (live preview and speaker labels).
import type { ModelGroup } from '../../shared/models';

export type ModelRoot = 'whisper' | 'live';

export interface CatalogFile {
  url: string;
  root: ModelRoot;
  /** Where it goes. For an archive, where it waits while it's unpacked. */
  to: string;
  sha256: string;
  sizeMb: number;
  /** "engine": unpack everything into `into`. "dlls": keep only the DLLs. The archive is then deleted. */
  unpack?: { kind: 'engine' | 'dlls'; into: string };
}

export interface CatalogItem {
  id: string;
  name: string;
  technical: string;
  description: string;
  group: ModelGroup;
  platforms: NodeJS.Platform[];
  files: CatalogFile[];
  /** Must all exist for it to count as installed. */
  present: { root: ModelRoot; path: string }[];
  /** What Remove deletes. */
  removes: { root: ModelRoot; path: string }[];
  notice?: { root: ModelRoot; to: string; text: string };
  selectable: boolean;
}

/** A fixed Hugging Face commit, so a file can't change underneath the hashes. */
const WHISPER_HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1';
const PARAKEET_HF = 'https://huggingface.co/altunenes/parakeet-rs/resolve/664cc742197053fa11afd12f5100749fb8000181';
/** Fluid Speech Pro's ONNX export, pinned to one commit. */
const FLUID_HF = 'https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/resolve/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581';
const PY = 'https://files.pythonhosted.org/packages';
const BOTH: NodeJS.Platform[] = ['darwin', 'win32'];

function whisper(id: string, name: string, description: string, sha256: string, sizeMb: number): CatalogItem {
  const to = `models/ggml-${id}.bin`;
  return {
    id,
    name,
    technical: id,
    description,
    group: 'dictation',
    platforms: BOTH,
    selectable: true,
    files: [{ url: `${WHISPER_HF}/ggml-${id}.bin`, root: 'whisper', to, sha256, sizeMb }],
    present: [{ root: 'whisper', path: to }],
    removes: [{ root: 'whisper', path: to }],
  };
}

const LIVE_DIR = 'nemotron-speech-streaming-en-0.6b';
/** Same folder name as FLUID_DIR_NAME in stt/parakeet.ts (a test keeps them in step). */
const FLUID_DIR = 'fluid-speech-pro-onnx';
export const FLUID_ITEM_ID = 'fluid-speech-pro';
/** Same folder name as NEMOTRON_MULTI_DIR_NAME in live/engines.ts (a test keeps them in step). */
const LIVE_MULTI_DIR = 'nemotron-3.5-asr-streaming-0.6b-onnx';
export const LIVE_LANGUAGES_ITEM_ID = 'live-preview-languages';
const SPEAKERS_DIR = 'nemotron-3-diarization';

const liveFile = (file: string, sha256: string, sizeMb: number): CatalogFile => ({ url: `${PARAKEET_HF}/nemotron-speech-streaming-en-0.6b/${file}`, root: 'live', to: `${LIVE_DIR}/${file}`, sha256, sizeMb });
const liveMultiFile = (file: string, sha256: string, sizeMb: number): CatalogFile => ({ url: `${PARAKEET_HF}/${LIVE_MULTI_DIR}/${file}`, root: 'live', to: `${LIVE_MULTI_DIR}/${file}`, sha256, sizeMb });
const fluidFile = (file: string, sha256: string, sizeMb: number): CatalogFile => ({ url: `${FLUID_HF}/${file}`, root: 'live', to: `${FLUID_DIR}/${file}`, sha256, sizeMb });
const wheel = (urlPath: string, sha256: string, sizeMb: number): CatalogFile => ({
  url: `${PY}/${urlPath}`,
  root: 'live',
  to: `downloads/${urlPath.split('/').pop()}`,
  sha256,
  sizeMb,
  unpack: { kind: 'dlls', into: 'cuda' },
});

export const CATALOG: CatalogItem[] = [
  whisper('base.en', 'Fast', 'Quickest. Good for short dictations, and works on any computer. English only.', 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002', 148),
  whisper('small.en', 'Balanced', 'More accurate than Fast, and still quick without a graphics card. English only.', 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', 488),
  whisper('large-v3-turbo-q5_0', 'Accurate', 'The most accurate choice for most people. Best with a graphics chip. Understands Spanish and many other languages.', '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2', 574),
  // The same sizes as Fast and Balanced, trained on many languages. Used automatically when Language isn't English.
  whisper('base', 'Fast, any language', 'As quick as Fast, and understands Spanish and many other languages. Used for them when your model is English only.', '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe', 148),
  whisper('small', 'Balanced, any language', 'As accurate as Balanced, and understands Spanish and many other languages.', '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', 488),
  {
    id: 'live-preview',
    name: 'Live Preview',
    technical: 'NVIDIA Nemotron Speech Streaming',
    description: 'Shows your words while you talk. Without it, Live dictation uses the Fast model instead. English only.',
    group: 'extras',
    platforms: BOTH,
    selectable: false,
    files: [
      liveFile('config.json', 'c0e8b98c0f25182930e69ef35dbd71452d44fc2113d36d0bfe5bfa272fa6c950', 1),
      liveFile('tokenizer.model', '07d4e5a63840a53ab2d4d106d2874768143fb3fbdd47938b3910d2da05bfb0a9', 1),
      liveFile('decoder_joint.onnx', '637bac59ac84100896c30cee6b5d9493977460abcc997f3ce52c3122ff4b1bd5', 36),
      liveFile('encoder.onnx', 'ac093bfc3f8d01355bc0860a94bed02a2f4db2bc1417c76b45c3b507d82f4d28', 5),
      liveFile('encoder.onnx.data', '992b42cb1deaca0b4758ab00dbb87f05065a32150c001c898f40287134387bac', 2437),
    ],
    present: ['encoder.onnx', 'encoder.onnx.data', 'decoder_joint.onnx', 'tokenizer.model'].map((f) => ({ root: 'live' as const, path: `${LIVE_DIR}/${f}` })),
    removes: [{ root: 'live', path: LIVE_DIR }],
    notice: {
      root: 'live',
      to: `${LIVE_DIR}/LICENSE-NOTICE.txt`,
      text: `NVIDIA Nemotron Speech Streaming (nemotron-speech-streaming-en-0.6b)
Licensed by NVIDIA Corporation under the NVIDIA Open Model License.
https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/
Model card: https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b
These ONNX files are the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft for use on this computer; they are not part of Updraft and are not redistributed by it.
`,
    },
  },
  {
    // The live box for other languages, with Settings › Speaking › Live dictation in other languages on (off by default).
    id: LIVE_LANGUAGES_ITEM_ID,
    name: 'Live Preview, other languages',
    technical: 'NVIDIA Nemotron 3.5 ASR Streaming (multilingual)',
    description: 'Shows your words while you talk when Language isn\'t English: Spanish and many other languages. Turn it on in Settings, under Speaking.',
    group: 'extras',
    platforms: BOTH,
    selectable: false,
    files: [
      liveMultiFile('config.json', 'd538922d70151e2a0bc1153d8e02cdf341d8d059d1e33ab4365cdb1a958c3fcc', 1),
      liveMultiFile('tokenizer.model', 'ce3895e40806f02a26c3a225161b96ef682d6c0054bae32a245dec4258d7d291', 1),
      liveMultiFile('decoder_joint.onnx', 'a4258dfb3a4c5c15ef3ff7e52483bf9b4fcf721ae5a8d2dac777178e8fa39252', 98),
      liveMultiFile('encoder.onnx', '487519292b5b12178442dabc9ad5803f859354680ec929140d4027dceb16a20d', 5),
      liveMultiFile('encoder.onnx.data', '1cdddec47b0570170183716dff74df8ca827facb41b11302ebdd479616171988', 2496),
    ],
    present: ['encoder.onnx', 'encoder.onnx.data', 'decoder_joint.onnx', 'tokenizer.model'].map((f) => ({ root: 'live' as const, path: `${LIVE_MULTI_DIR}/${f}` })),
    removes: [{ root: 'live', path: LIVE_MULTI_DIR }],
    notice: {
      root: 'live',
      to: `${LIVE_MULTI_DIR}/LICENSE-NOTICE.txt`,
      text: `NVIDIA Nemotron 3.5 ASR Streaming (nemotron-3.5-asr-streaming-0.6b), used for Updraft's live preview in languages other than English.
Licensed by NVIDIA Corporation under the OpenMDW License 1.1: https://openmdw.ai/license/1-1/
Model card: https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b
These ONNX files are the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft for use on this computer; they are not part of Updraft and are not redistributed by it.
`,
    },
  },
  {
    // The final text with Settings › Speaking › Speech engine set to Fluid Speech Pro. Whisper stays the way back.
    id: FLUID_ITEM_ID,
    name: 'Fluid Speech Pro (fast)',
    technical: 'Fluid Speech Pro by FluidVoice (Parakeet TDT, int8)',
    description: 'A faster speech engine for the text you paste. Choose it in Settings, under Speaking. English and 24 other European languages.',
    group: 'extras',
    platforms: BOTH,
    selectable: false,
    files: [
      // Each .data file must sit next to its graph under the same name: the graph finds its weights by that name.
      fluidFile('encoder-model.int8.onnx', '07ad77459bd3bb165c2c53e978ed1dfd64c6e129b18af2ec5ee38343be1d4451', 1),
      fluidFile('encoder-model.int8.onnx.data', 'd2f8bfbb1fa399f207cde85aa3fabee0d67f6730cb31cbf31832c10de69f9c3c', 746),
      fluidFile('decoder_joint-model.int8.onnx', '59e3ff4b22b6629bc5a23e627daff7697ec232d2d4e6de50597c907f4038bd29', 1),
      fluidFile('decoder_joint-model.int8.onnx.data', '3c7a1e90be06acc16d858b989700cdb51f761c6129a45b0bdc0378f2b40a28a4', 54),
      fluidFile('vocab.txt', 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d', 1),
      fluidFile('config.json', '21565538716b1cb134a096e3df9fa3f27f0470bc09c596d9faa578dc27d945d5', 1),
      fluidFile('LICENSE', '9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411', 1),
      fluidFile('NOTICE', 'fb46bca8b337792a755ec6c77e0e33ebd27d181f46540e4b88382d179942625c', 1),
    ],
    present: ['encoder-model.int8.onnx', 'encoder-model.int8.onnx.data', 'decoder_joint-model.int8.onnx', 'decoder_joint-model.int8.onnx.data', 'vocab.txt'].map((f) => ({ root: 'live' as const, path: `${FLUID_DIR}/${f}` })),
    removes: [{ root: 'live', path: FLUID_DIR }],
    notice: {
      root: 'live',
      to: `${FLUID_DIR}/LICENSE-NOTICE.txt`,
      text: `Fluid Speech Pro by FluidVoice (fluid-speech-pro-onnx, int8), used for Updraft's final dictation text when you choose it.
Licensed by FluidVoice under Creative Commons Attribution 4.0 (CC BY 4.0), the LICENSE file next to this one.
Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra, both CC BY 4.0 (see NOTICE).
Credit: "Fluid Speech Pro by FluidVoice. Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra."
Model card: https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx (commit fa588e9f).
Downloaded by Updraft for use on this computer; it is not part of Updraft and is not redistributed by it.
`,
    },
  },
  {
    id: 'speaker-labels',
    name: 'Speaker Labels',
    technical: 'NVIDIA Nemotron-3 Diarization',
    description: 'Tells people apart in a meeting, as Speaker 1, 2 and 3. Turn it on in Settings, under Meetings.',
    group: 'extras',
    platforms: BOTH,
    selectable: false,
    files: [
      { url: `${PARAKEET_HF}/nemotron-3-diarization/nemotron3_diar_v3.onnx`, root: 'live', to: `${SPEAKERS_DIR}/nemotron3_diar_v3.onnx`, sha256: 'c32d6056f1ca52bdd50a74e1e7c66d91e5147bc29f19ffa4c39cbe5452397d15', sizeMb: 384 },
      { url: `${PARAKEET_HF}/nemotron-3-diarization/LICENSE`, root: 'live', to: `${SPEAKERS_DIR}/LICENSE`, sha256: '14cf93aed5ee7c72516170ecb65fb6d7e54ef19217d328c8b00b78eaf61c8b36', sizeMb: 1 },
    ],
    present: [{ root: 'live', path: `${SPEAKERS_DIR}/nemotron3_diar_v3.onnx` }],
    removes: [{ root: 'live', path: SPEAKERS_DIR }],
    notice: {
      root: 'live',
      to: `${SPEAKERS_DIR}/LICENSE-NOTICE.txt`,
      text: `NVIDIA Nemotron-3 Diarization (Streaming Sortformer v3), used for Updraft's automatic speaker labels.
Licensed by NVIDIA Corporation under the OpenMDW License 1.1 (the LICENSE file next to this one).
Model card: https://huggingface.co/nvidia/Nemotron-3-Diarization
This ONNX file is the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft for use on this computer; it is not part of Updraft and is not redistributed by it.
`,
    },
  },
  {
    id: 'nvidia-speed',
    name: 'NVIDIA speed files',
    technical: 'CUDA engine, CUDA 13 and cuDNN 9 runtime',
    description: 'Lets dictation, Live Preview and Speaker Labels run on your NVIDIA graphics card, which is much faster.',
    group: 'nvidia',
    platforms: ['win32'],
    selectable: false,
    files: [
      { url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip', root: 'whisper', to: 'downloads/whisper-bin-win-cuda-12.4.0-x64.zip', sha256: '34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039', sizeMb: 702, unpack: { kind: 'engine', into: 'cuda' } },
      wheel('86/00/d5436004268f049214193659ebc36550b5ef3925c3d13b4cc980e13be6f5/nvidia_cuda_runtime-13.4.92-py3-none-win_amd64.whl', '08dca5e4aba480c2fd5b55075c0fa71b84ef9dcf0521f2d58baa14a803a7311c', 3),
      wheel('a3/df/f1246959833e2c437db8be3e5b477f66b87f8817821ed40de6c7561c9a36/nvidia_cublas-13.8.0.4-py3-none-win_amd64.whl', '8c5494423bb8a46822cb6b0cb95d7fa4be2d7b96a31155dff083839ec8297910', 423),
      wheel('7b/cc/be7fe31058127336a66c88414a2ecc6beecf680baf85994a43eaf292b202/nvidia_cufft-12.4.0.43-py3-none-win_amd64.whl', '4ff7075f2d0b5f69291f70938d37a86ec632cbe5747184c74ba1f50f17accacc', 161),
      wheel('64/5b/aa91896f64444eff1dd7f189f4db05046c7f0ba08c0f531283c1c1aac581/nvidia_cuda_nvrtc-13.4.92-py3-none-win_amd64.whl', '6af7ac5372920f6a7a560d0699348560fe44cb52c1d722d6afd3119f8af948c4', 47),
      wheel('51/d6/dc4820f46f192e566f3e589e166fc7600acce5b0a09681cf25cdef20acfc/nvidia_cudnn_cu13-9.28.0.42-py3-none-win_amd64.whl', 'fdddb1a8be28b5c95893bb1646822c53b3cf4a762e957c74ee1dd8f411993f05', 406),
    ],
    present: [
      { root: 'whisper', path: 'cuda/Release/whisper-server.exe' },
      { root: 'live', path: 'cuda/cudnn64_9.dll' },
    ],
    removes: [
      { root: 'whisper', path: 'cuda' },
      { root: 'live', path: 'cuda' },
    ],
  },
];

export function catalogFor(platform: NodeJS.Platform): CatalogItem[] {
  return CATALOG.filter((item) => item.platforms.includes(platform));
}

export function itemSizeMb(item: CatalogItem): number {
  return item.files.reduce((n, f) => n + f.sizeMb, 0);
}
