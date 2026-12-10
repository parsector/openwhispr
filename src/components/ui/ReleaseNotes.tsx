import type { ReactNode } from "react";
import { MarkdownRenderer } from "./MarkdownRenderer";

interface ReleaseNotesProps {
  notes?: string;
  children?: ReactNode;
}

export function ReleaseNotes({ notes, children }: ReleaseNotesProps) {
  if (!children && !notes?.trim()) return null;

  return (
    <div className="max-h-64 max-w-[65ch] min-h-0 overflow-y-auto overscroll-contain pe-2 text-xs leading-relaxed text-secondary wrap-anywhere [&_ul]:list-disc [&_ul]:ps-4 [&_ul]:mb-2 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:ps-4 [&_ol]:mb-2 [&_ol]:space-y-1 [&_li]:ps-1 [&_p]:mb-2 [&_p:last-child]:mb-0 [&_a]:text-brand [&_a]:underline [&_:is(h1,h2,h3,h4,h5,h6)]:text-xs [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:text-primary [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1.5 [&_:is(h1,h2,h3,h4,h5,h6):first-child]:mt-0 [&_strong]:font-semibold [&_blockquote]:border-s-2 [&_blockquote]:border-default [&_blockquote]:ps-2.5 [&_blockquote]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-surface-secondary [&_pre]:p-2 [&_pre]:my-1.5 [&_code]:font-mono [&_code]:text-[11px] [&>div+div]:mt-3 [&_:last-child]:mb-0">
      {children ?? <MarkdownRenderer content={notes ?? ""} />}
    </div>
  );
}
