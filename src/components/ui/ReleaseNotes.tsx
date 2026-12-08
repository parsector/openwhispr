import { MarkdownRenderer } from "./MarkdownRenderer";

interface ReleaseNotesProps {
  notes: string;
}

export function ReleaseNotes({ notes }: ReleaseNotesProps) {
  return (
    <div className="max-h-64 overflow-y-auto overscroll-contain pe-2 text-xs leading-relaxed text-secondary wrap-break-word [&_h1]:text-primary [&_h2]:text-primary [&_h3]:text-primary">
      <MarkdownRenderer content={notes} />
    </div>
  );
}
