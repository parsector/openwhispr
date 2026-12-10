export function localToday(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function isSnoozed(row, now = new Date()) {
  return (
    row.status === "open" &&
    !row.archived_at &&
    Boolean(row.snoozed_until) &&
    new Date(row.snoozed_until).getTime() > now.getTime()
  );
}

export function isOverdue(row, now = new Date()) {
  return (
    row.status === "open" &&
    row.direction !== "waiting" &&
    Boolean(row.due_date) &&
    row.due_date < localToday(now) &&
    !isSnoozed(row, now)
  );
}
