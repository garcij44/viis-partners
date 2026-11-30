/**
 * The global acknowledgement budget: at most `cap` acknowledgements in any
 * rolling hour, across every client address. The per-address rate limit
 * cannot stop a bot that rotates addresses; this caps what such a bot can
 * make the domain send, whatever it rotates.
 *
 * The window is a list of send times (epoch milliseconds). The arithmetic
 * lives here, free of storage, so it is tested directly; TableLeadStore
 * persists the list in one entity.
 */
export const ACK_WINDOW_MS = 3_600_000;

/**
 * Returns the window to store if one more acknowledgement fits (the send
 * times still inside the hour, plus `nowMs`), or null when it is full.
 * Expired times are dropped on every write, so the list never exceeds `cap`.
 */
export function admitAck(sent: readonly number[], nowMs: number, cap: number): number[] | null {
  const recent = sent.filter((at) => at > nowMs - ACK_WINDOW_MS);
  return recent.length < cap ? [...recent, nowMs] : null;
}

export const formatWindow = (sent: readonly number[]): string => sent.join(',');

/** Unparseable entries are ignored rather than trusted. */
export const parseWindow = (value: unknown): number[] =>
  typeof value === 'string' && value !== ''
    ? value.split(',').map(Number).filter((at) => Number.isSafeInteger(at) && at > 0)
    : [];
