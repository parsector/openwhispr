import type { Commitment } from "../types/electron";
import { isSnoozed } from "../helpers/commitments/overdue";

/** Refresh at the first pending wake time; late timers use the current time. */
export function scheduleSnoozeExpiry(rows: Commitment[], refresh: () => void): () => void {
  const now = new Date();
  const expiry = Math.min(
    ...rows.filter((row) => isSnoozed(row, now)).map((row) => Date.parse(row.snoozed_until!))
  );
  if (!Number.isFinite(expiry)) return () => {};
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    // Long mutes must not overflow setTimeout's signed 32-bit delay.
    timer = setTimeout(
      () => {
        if (Date.now() < expiry) schedule();
        else refresh();
      },
      Math.min(Math.max(0, expiry - Date.now()), 2 ** 31 - 1)
    );
  };
  schedule();
  return () => clearTimeout(timer);
}
