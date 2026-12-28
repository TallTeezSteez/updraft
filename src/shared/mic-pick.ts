// Which mic to record dictation with. Pure, so the browser-side recorder and the tests share it.

const BLUETOOTH = /bluetooth|airpods|beats|hands-?free|headset/i;
const BUILT_IN = /built-?in|macbook|imac|internal/i;

/**
 * A Bluetooth headset's mic switches it to low-quality call audio, so your music goes muffled until a second or two
 * after the mic closes. If the default input is one, use the computer's own mic (if it has one) instead.
 */
export function pickMic(inputs: { deviceId: string; label: string }[]): string | undefined {
  const def = inputs.find((d) => d.deviceId === 'default');
  if (!def || !BLUETOOTH.test(def.label)) return undefined;
  const own = inputs.find((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && BUILT_IN.test(d.label) && !BLUETOOTH.test(d.label));
  return own?.deviceId;
}
