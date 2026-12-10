import React from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import TodoRow from "./components/todos/TodoRow";
import type { Commitment } from "./types/electron";
import english from "./locales/en/translation.json";
import "./index.css";

const i18n = i18next.createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { translation: english } },
  interpolation: { escapeValue: false },
});
// This checkout calls tomorrow "Tomorrow". Exercise the reported countdown
// copy through the same real upcoming-date branch, without changing production strings.
i18n.addResource("en", "translation", "todos.tomorrow", "1 day left");

const rows = [
  { id: "tomorrow", text: "Send tomorrow's report", due_date: "2026-12-11" },
  { id: "late", text: "Send the overdue report", due_date: "2026-12-08" },
  {
    id: "snoozed",
    text: "Send the snoozed report",
    due_date: "2026-12-08",
    snoozed_until: "2026-12-11T09:00:00Z",
  },
  { id: "today", text: "Send today's report", due_date: "2026-12-10" },
  { id: "no-date", text: "Send the undated report", due_date: null },
  { id: "empty-date", text: "Send the empty-date report", due_date: "" },
  { id: "later", text: "Send next week's report", due_date: "2026-12-15" },
].map((row) => ({
  status: "open",
  direction: "owe",
  created_at: "2026-12-01",
  person: null,
  quote: null,
  source_note_id: null,
  mention_count: 1,
  pinned_fields: "[]",
  source_removed: 0,
  ...row,
})) as Commitment[];

function Fixture() {
  const [items, setItems] = React.useState(rows);
  return (
    <I18nextProvider i18n={i18n}>
      <main className="mx-auto my-8 max-w-4xl bg-surface-primary text-primary">
        <h1 className="px-[26px] py-4 text-lg">Todo row date / action swap</h1>
        {items.map((row) => (
          <section key={row.id} data-case={row.id}>
            <TodoRow
              row={row}
              onComplete={() => {}}
              onReject={() => {}}
              onDue={(changed, input) => {
                if (input.action === "push") return;
                setItems((current) =>
                  current.map((item) =>
                    item.id === changed.id
                      ? { ...item, due_date: input.action === "clear" ? null : input.date! }
                      : item
                  )
                );
              }}
              onPerson={() => {}}
              onOpenNote={() => {}}
              onSnooze={async () => {}}
            />
          </section>
        ))}
      </main>
    </I18nextProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
