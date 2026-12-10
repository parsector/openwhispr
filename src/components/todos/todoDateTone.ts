import type { Commitment } from "../../types/electron";
import { isOverdue, isSnoozed, localToday } from "../../helpers/commitments/overdue";

export type TodoDateTone = "late" | "parked" | "soon" | "later";

export function todoDateTone(row: Commitment, now: Date): TodoDateTone {
  if (isSnoozed(row, now)) return "parked";
  if (isOverdue(row, now)) return "late";
  if (!row.due_date) return "later";

  // The week ends on Sunday. Extend through three local calendar days when
  // that reaches further, including Monday when looking ahead from Friday.
  const daysAhead = Math.max(3, (7 - now.getDay()) % 7);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead);
  return row.due_date >= localToday(now) && row.due_date <= localToday(end) ? "soon" : "later";
}
