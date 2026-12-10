export function isUnread(row) {
  return row.seen_at === null && row.status === "open";
}
