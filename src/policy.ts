export interface Timing {
  promptAfterHours: number;
  reminderAfterHours: number;
  releaseAfterHours: number;
}

export const LEGACY_TIMING: Timing = {
  promptAfterHours: 48,
  reminderAfterHours: 60,
  releaseAfterHours: 72,
};

const hour = 60 * 60;

export type Phase = 'unarmed' | 'armed' | 'released';
export interface SwitchState {
  status: Phase;
  cycle_id: string | null;
  last_checkin_at: number | null;
  prompt_sent_at: number | null;
  reminder_sent_at: number | null;
  reminder_email_sent_at: number | null;
  release_started_at: number | null;
}

export function dueActions(state: SwitchState, now: number, timing: Timing): {
  prompt: boolean;
  reminder: boolean;
  reminderEmail: boolean;
  release: boolean;
} {
  if (state.status !== 'armed' || state.last_checkin_at === null) {
    return { prompt: false, reminder: false, reminderEmail: false, release: false };
  }
  const elapsed = now - state.last_checkin_at;
  // Once release is due, finish that transition before sending more reminders.
  if (elapsed >= timing.releaseAfterHours * hour) {
    return { prompt: false, reminder: false, reminderEmail: false, release: true };
  }
  return {
    prompt: elapsed >= timing.promptAfterHours * hour &&
      elapsed < timing.reminderAfterHours * hour && state.prompt_sent_at === null,
    reminder: elapsed >= timing.reminderAfterHours * hour && state.reminder_sent_at === null,
    reminderEmail: elapsed >= timing.reminderAfterHours * hour && state.reminder_email_sent_at === null,
    release: false,
  };
}

export function nextCheckinAt(lastCheckin: number, timing: Timing): number {
  return lastCheckin + timing.promptAfterHours * hour;
}
