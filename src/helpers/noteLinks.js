// Markdown escaping used by both the editor and main's backlink scan.
const ESCAPED = /\\([`*\\~[\]_])/g;
export const unescapeMd = (s) =>
  s.replace(ESCAPED, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// Brackets dropped as cleanTitle drops them from saved links.
export const normalizeNoteTitle = (s) =>
  s.replace(/[[\]]/g, " ").trim().replace(/\s+/g, " ").toLowerCase();

export function noteLinkTargets(content, enhanced) {
  const pattern = /\\?\[\\?\[((?:\\.|[^\]\\\n])+?)\\?\]\\?\](?!\(http)/g;
  const targets = new Set();
  for (const text of [content, enhanced]) {
    // Avoid trying every opening bracket in a long unfinished paste.
    if (!text?.includes("[") || (!text.includes("]]") && !text.includes("]\\]"))) continue;
    for (const match of text.matchAll(pattern)) {
      const key = normalizeNoteTitle(unescapeMd(match[1]));
      if (key) targets.add(key);
    }
  }
  return [...targets];
}
