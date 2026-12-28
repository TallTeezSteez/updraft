// Test-only slim pill experiments (UPDRAFT_EXP_PILL), for finding out what slows a dictation down. Honoured only when
// stage timing (UPDRAFT_STAGE_CSV) is on too, and read once at startup. Unset: the pill behaves exactly as it does today.
//   hide: the slim pill's window hides at key release and shows again with the result (done/info/error).
//   anim: from key release until the result, a 1x1 px element in the pill page keeps a tiny animation running, so the
//         compositor keeps producing frames; it stops at the result.

export const PILL_EXPERIMENT_ENV = 'UPDRAFT_EXP_PILL';

export type PillExperiment = 'hide' | 'anim';

/** The experiment in force, or null (also null without UPDRAFT_STAGE_CSV, or for any other value). */
export function pillExperiment(env: Record<string, string | undefined>): PillExperiment | null {
  if (!env.UPDRAFT_STAGE_CSV) return null;
  const value = env[PILL_EXPERIMENT_ENV];
  return value === 'hide' || value === 'anim' ? value : null;
}

/** anim: whether the keep-alive animation runs for this pill state (slim pill, key release until the result). */
export function keepAliveFor(slim: boolean, kind: string): boolean {
  return slim && (kind === 'transcribing' || kind === 'polishing');
}
