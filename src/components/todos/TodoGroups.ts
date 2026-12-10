import type { Commitment } from "../../types/electron";
import { isOverdue, localToday as localDate } from "../../helpers/commitments/overdue";

export type TodoGroup = "overdue" | "today" | "upcoming" | "noDate" | "waiting";
export const GROUP_ORDER: TodoGroup[] = ["overdue", "today", "upcoming", "noDate", "waiting"];

export { localDate };

export function groupFor(row: Commitment, now = new Date()): TodoGroup {
  if (row.direction === "waiting") return "waiting";
  if (!row.due_date) return "noDate";
  const today = localDate(now);
  // Snooze mutes lateness, but the row keeps its original date group and order.
  if (isOverdue({ ...row, snoozed_until: null }, now)) return "overdue";
  if (row.due_date <= today) return "today";
  return "upcoming";
}

export function groupTodos(
  rows: Commitment[],
  now = new Date()
): Array<{ key: TodoGroup; rows: Commitment[] }> {
  return GROUP_ORDER.map((key) => ({ key, rows: rows.filter((row) => groupFor(row, now) === key) }))
    .filter((group) => group.rows.length)
    .map((group) => ({
      ...group,
      rows: group.rows.sort(
        (a, b) =>
          (a.due_date || "9999").localeCompare(b.due_date || "9999") ||
          a.created_at.localeCompare(b.created_at)
      ),
    }));
}
