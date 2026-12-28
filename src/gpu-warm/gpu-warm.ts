// Hidden window (gpuWarmOnKeyDown, Windows only): a small throwaway WebGPU workload that brings the graphics card up
// to full clocks while the dictation hotkey is held. Main calls start() at key-down and stop() at key-up through
// webContents.executeJavaScript. It reads and writes only its own scratch buffer; no audio, no text.
//
// Shape (measured on the RTX 4080): RAMP_MS of back-to-back work first, then
// PULSE_WORK_MS of work every PULSE_EVERY_MS (about 30% busy) so the clocks stay up until you let go.

/** Back-to-back work at key-down, to lift the clocks. */
export const RAMP_MS = 200;
/** Then this much work... */
export const PULSE_WORK_MS = 15;
/** ...every this often. */
export const PULSE_EVERY_MS = 50;
/** Safety cap: stop by itself after the longest possible recording (5 min) plus a little, even if stop never comes. */
export const MAX_RUN_MS = 5 * 60_000 + 10_000;
/** One dispatch: 4096 x 256 threads, each 50,000 multiply-adds (about 3-6 ms on the RTX 4080). */
const GROUPS = 4096;
const ITERATIONS = 50_000;

// The few WebGPU pieces used here (the DOM typings don't include WebGPU).
interface GpuBufferLike {
  destroy(): void;
}
interface GpuComputePass {
  setPipeline(p: unknown): void;
  setBindGroup(i: number, g: unknown): void;
  dispatchWorkgroups(x: number): void;
  end(): void;
}
interface GpuDeviceLike {
  createShaderModule(d: { code: string }): unknown;
  createComputePipeline(d: { layout: 'auto'; compute: { module: unknown; entryPoint: string } }): { getBindGroupLayout(i: number): unknown };
  createBuffer(d: { size: number; usage: number }): GpuBufferLike;
  createBindGroup(d: { layout: unknown; entries: { binding: number; resource: { buffer: GpuBufferLike } }[] }): unknown;
  createCommandEncoder(): { beginComputePass(): GpuComputePass; finish(): unknown };
  queue: { submit(c: unknown[]): void; onSubmittedWorkDone(): Promise<void> };
  lost: Promise<unknown>;
}
interface GpuLike {
  requestAdapter(o: { powerPreference: 'high-performance' }): Promise<{ requestDevice(): Promise<GpuDeviceLike> } | null>;
}
/** GPUBufferUsage.STORAGE */
const USAGE_STORAGE = 0x80;

const SHADER = `
@group(0) @binding(0) var<storage, read_write> buf: array<f32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  var x = f32(id.x) * 0.001;
  for (var i = 0u; i < ${ITERATIONS}u; i++) { x = x * 1.0001 + 0.0001; }
  buf[id.x] = x;
}`;

let dispatch: (() => Promise<void>) | null = null;
/** Goes up with each start and stop: a run that was stopped or replaced ends at its next check. */
let run = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

async function init(): Promise<boolean> {
  const gpu = (navigator as unknown as { gpu?: GpuLike }).gpu;
  if (!gpu) return false;
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return false;
  const device = await adapter.requestDevice();
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: SHADER }), entryPoint: 'main' } });
  const buffer = device.createBuffer({ size: 4 * 256 * GROUPS, usage: USAGE_STORAGE });
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] });
  dispatch = async () => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(GROUPS);
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
  };
  void device.lost.then(() => {
    dispatch = null;
  });
  // Compile and run it once now, so key-down doesn't pay for it.
  await dispatch();
  return true;
}

/** Runs dispatches back to back for `ms`, or until this run is stopped. */
async function workFor(id: number, ms: number): Promise<void> {
  const end = performance.now() + ms;
  do {
    if (id !== run || !dispatch) return;
    await dispatch();
  } while (performance.now() < end);
}

/** Key down. Resolves true once the ramp has run (false if WebGPU isn't available). */
async function start(): Promise<boolean> {
  stop();
  if (!dispatch) return false;
  const id = ++run;
  const startedAt = performance.now();
  await workFor(id, RAMP_MS);
  const ran = id === run;
  const pulse = async () => {
    if (id !== run) return;
    if (performance.now() - startedAt > MAX_RUN_MS) {
      stop();
      return;
    }
    await workFor(id, PULSE_WORK_MS);
    if (id === run) timer = setTimeout(() => void pulse(), PULSE_EVERY_MS - PULSE_WORK_MS);
  };
  if (ran) timer = setTimeout(() => void pulse(), PULSE_EVERY_MS - PULSE_WORK_MS);
  return ran;
}

/** Key up: no new work is submitted after this (one dispatch already on the card finishes in a few ms). */
function stop(): void {
  run++;
  if (timer) clearTimeout(timer);
  timer = null;
}

(globalThis as unknown as { updraftGpuWarm: unknown }).updraftGpuWarm = { init, start, stop };
