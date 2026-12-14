/**
 * "Linked from" bar shown above a note when other notes
 * link to it with [[its title]]. Click a name to open that note.
 */
import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import { tb } from "./translate";
import {
  backlinksTo,
  loadNotes,
  onNotesIndexChange,
  noteIndexStatus,
  openNote,
  type IndexedNote,
} from "./noteLinkIndex";

export function NoteBacklinks({
  noteId,
  title,
  className,
}: {
  noteId: number;
  title: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [links, setLinks] = useState<IndexedNote[]>([]);
  const [status, setStatus] = useState(noteIndexStatus);

  useEffect(() => {
    const refresh = () => {
      setStatus(noteIndexStatus());
      setLinks(backlinksTo(title || "", noteId));
    };
    const unsubscribe = onNotesIndexChange(refresh);
    void loadNotes();
    refresh();
    return unsubscribe;
  }, [noteId, title]);

  if (status === "ready" && !links.length) return null;
  return (
    <div className={className}>
      <div className="rte-backlinks">
        <span className="rte-backlinks-label">{tb("backlinks.label")}</span>
        {status === "loading" && <span role="status">{t("notes.folderMore.loading")}</span>}
        {status === "failed" && (
          <button type="button" className="rte-backlink" onClick={() => void loadNotes(0)}>
            {t("notes.folderMore.retry")}
          </button>
        )}
        {status === "ready" &&
          links.slice(0, 12).map((note) => (
            <button
              key={note.id}
              type="button"
              className="rte-backlink"
              onClick={() => openNote(note.id)}
            >
              {note.title || tb("backlinks.untitled")}
            </button>
          ))}
        {status === "ready" && links.length > 12 && (
          <span className="rte-backlinks-label">
            {tb("backlinks.more", { count: links.length - 12 })}
          </span>
        )}
      </div>
    </div>
  );
}
