/** Reads a mono 16-bit PCM WAV, walking chunks so non-canonical headers (e.g. Windows TTS output) work. */
export function decodeWav(file: Buffer): { pcm: Buffer; sampleRate: number } {
  if (file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let sampleRate = 0;
  for (let p = 12; p + 8 <= file.length; ) {
    const id = file.toString('ascii', p, p + 4);
    const size = file.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      if (file.readUInt16LE(p + 8) !== 1 || file.readUInt16LE(p + 10) !== 1 || file.readUInt16LE(p + 22) !== 16) {
        throw new Error('only mono 16-bit PCM WAV is supported');
      }
      sampleRate = file.readUInt32LE(p + 12);
    } else if (id === 'data') {
      return { pcm: file.subarray(p + 8, p + 8 + size), sampleRate };
    }
    p += 8 + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

/** Max absolute sample of 16-bit PCM, in [0, 1]. */
export function peakOf(pcm: Buffer): number {
  let max = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
  return max / 0x8000;
}

/** Wraps mono/multichannel 16-bit little-endian PCM in a canonical 44-byte WAV header. */
export function encodeWav(pcm: Buffer, sampleRate: number, channels = 1): Buffer {
  const bytesPerSample = 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byte rate
  header.writeUInt16LE(channels * bytesPerSample, 32); // block align
  header.writeUInt16LE(8 * bytesPerSample, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
