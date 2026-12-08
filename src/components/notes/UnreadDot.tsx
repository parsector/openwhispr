import { useNoteUnread } from "../../stores/noteReadStore";
import { useTranslation } from "react-i18next";

// Anchor just beyond the text, without a gutter or an in-flow dot slot. The
// title's maximum width leaves the dot clear of the row's trailing controls in
// either state, so marking read never moves the title or those controls.
export function UnreadDot({ noteId }: { noteId: number }) {
  const unread = useNoteUnread(noteId);
  const { t } = useTranslation();
  return unread ? (
    <>
      <span
        aria-hidden="true"
        data-unread="true"
        className="absolute start-full ms-1.5 top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-brand-solid"
      />
      <span className="sr-only"> {t("notes.unread")}</span>
    </>
  ) : null;
}

export const UNREAD_TITLE_CLASS =
  "relative inline-flex min-w-0 max-w-[calc(100%-12px)] align-middle";

export function UnreadCount({ count }: { count: number }) {
  return count > 0 ? (
    <span className="shrink-0 rounded-full bg-brand-solid/10 px-1.5 text-[10px] text-badge-tinted-foreground tabular-nums">
      {count}
    </span>
  ) : null;
}
