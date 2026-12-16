// The "Tell rescuers what you need" card on the citizen's active-SOS screen:
// chip toggling, the one-line summary, which part of the card shows, and the
// send-state lines. Pure, no React Native imports, so `node --test` can load it.
//
// The SOS itself never waits for this: the card only appears after the SOS was
// sent. What the citizen picks is sent by sosDetailsQueue with the heartbeat.

import { needChipsFor } from './sosNeeds';

/** What the citizen picked and typed for the active SOS. */
export interface SosDetailsDraft {
  chipIds: string[];
  description: string;
}

/** Delivery state of the details: none picked yet, waiting to reach the server, or accepted. */
export type SosDetailsStatus = 'none' | 'pending' | 'sent';

/** Selects the chip, or unselects it when it was selected. Keeps the order of selection. */
export function toggleChip(selected: readonly string[], chipId: string): string[] {
  return selected.includes(chipId)
    ? selected.filter((id) => id !== chipId)
    : [...selected, chipId];
}

/**
 * The selected chips that the disaster type also shows, in their order.
 * Used when the disaster type changes: chips in both stay, others go quietly.
 * Duplicates and unknown ids are dropped.
 */
export function keepChipsFor(selected: readonly string[], disasterType: string | null | undefined): string[] {
  const known = new Set(needChipsFor(disasterType).map((c) => c.id));
  const kept: string[] = [];
  for (const id of selected) {
    if (known.has(id) && !kept.includes(id)) kept.push(id);
  }
  return kept;
}

/**
 * One line saying what was sent: the chip labels in the order the card shows
 * them, then the description in quotes. "No details" when there is neither.
 */
export function detailsSummary(
  chipIds: readonly string[],
  description: string,
  disasterType: string | null | undefined,
): string {
  const labels = needChipsFor(disasterType)
    .filter((c) => chipIds.includes(c.id))
    .map((c) => c.label);
  const text = description.trim();
  const parts: string[] = [];
  if (labels.length) parts.push(labels.join(', '));
  if (text) parts.push(`"${text}"`);
  return parts.length ? parts.join(' · ') : 'No details';
}

/** True when nothing is picked and nothing typed. */
export function isDraftEmpty(draft: SosDetailsDraft): boolean {
  return draft.chipIds.length === 0 && draft.description.trim() === '';
}

/**
 * Whether "Send details" can be pressed: there is something to send, or
 * details were sent before (sending an empty form then clears them).
 */
export function canSendDraft(draft: SosDetailsDraft, status: SosDetailsStatus): boolean {
  return status !== 'none' || !isDraftEmpty(draft);
}

/**
 * Which part of the card shows:
 * - `form`: chips, text box, Send details / Skip;
 * - `summary`: what was sent, with Edit details;
 * - `collapsed`: skipped before anything was sent, with Add details;
 * - `hidden`: the server closed this SOS, so details can no longer reach it.
 */
export type DetailsCardMode = 'form' | 'summary' | 'collapsed' | 'hidden';

export function detailsCardMode(input: {
  status: SosDetailsStatus;
  closed: boolean;
  editing: boolean;
  skipped: boolean;
}): DetailsCardMode {
  if (input.closed) return 'hidden';
  if (input.editing) return 'form';
  if (input.status !== 'none') return 'summary';
  return input.skipped ? 'collapsed' : 'form';
}

/** The send-state line under the summary; '' when nothing was sent. */
export function detailsStatusText(status: SosDetailsStatus): string {
  if (status === 'sent') return 'Sent to rescuers';
  if (status === 'pending') return 'Not sent yet: will send when you are online';
  return '';
}

/** The extra line while the details wait and the last try to reach the server failed. */
export const DETAILS_OFFLINE_TEXT =
  'Your SOS signal still works over Bluetooth, but written details need internet to reach rescuers.';
