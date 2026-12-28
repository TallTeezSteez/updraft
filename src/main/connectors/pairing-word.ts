// The one-time pairing word for "Connect a web app" (see PAIRING_WORD_ALPHABET in protocol.ts): 8 random Crockford
// base32 characters, 40 bits, made fresh for each pairing.
import { randomInt } from 'node:crypto';
import { PAIRING_WORD_ALPHABET, PAIRING_WORD_LENGTH } from './protocol';

export function randomPairingWord(): string {
  let s = '';
  for (let i = 0; i < PAIRING_WORD_LENGTH; i++) s += PAIRING_WORD_ALPHABET[randomInt(0, PAIRING_WORD_ALPHABET.length)];
  return s;
}
