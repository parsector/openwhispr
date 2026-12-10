import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, MoreHorizontal, X } from "../icons";
import type { Commitment } from "../../types/electron";
import { localDate } from "./TodoGroups";
import { isOverdue, isSnoozed } from "../../helpers/commitments/overdue";
import TodoSnooze from "./TodoSnooze";
import TodoPersonPicker from "./TodoPersonPicker";
import { boundedDateLabel } from "./todoDateLabel";
import { todoDateTone } from "./todoDateTone";
import { LocalApprovalCard } from "../chat/LocalApprovalCard";
import { useLocalApprovalStore } from "../../stores/localApprovalStore";
import TodoMentionInput from "./TodoMentionInput";
import { renderTodoText } from "./todoMentionDisplay";
import { isUnread } from "../../helpers/commitments/unread";
import { useTodoSeen } from "./useTodoSeen";

function peopleLabel(person: string | null): string {
  if (!person) return "";
  try {
    const parsed = JSON.parse(person);
    if (Array.isArray(parsed)) return parsed.join(", ");
  } catch {
    /* plain name */
  }
  return person;
}

export default function TodoRow({
  row,
  onComplete,
  onReject,
  onDue,
  onSnooze,
  onPerson,
  onText,
  onOpenNote,
  onDelete,
  onHandoff,
  onOpenAgentJob,
  projects = [],
  jobStatus,
  preparing = false,
  debugEnabled = false,
  menuOpen,
  onMenuChange,
}: {
  row: Commitment;
  onComplete: (row: Commitment) => void;
  onReject: (row: Commitment, reason: string | null) => void;
  onDue: (row: Commitment, input: { action: "push" | "pick" | "clear"; date?: string }) => void;
  onSnooze?: (row: Commitment, until: string) => Promise<void>;
  onPerson: (row: Commitment, person: string | null) => void;
  onText?: (row: Commitment, text: string) => void;
  onOpenNote: (id: number) => void;
  onDelete?: (row: Commitment) => void;
  onHandoff?: (row: Commitment, project: string) => void;
  onOpenAgentJob?: (id: string) => void;
  projects?: string[];
  jobStatus?: "pending" | "queued" | "running" | "done" | "failed" | "cancelled";
  preparing?: boolean;
  debugEnabled?: boolean;
  menuOpen?: boolean;
  onMenuChange?: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const contactHandlers = useTodoSeen(row);
  const unread = isUnread(row);
  const [showRule, setShowRule] = useState(unread);
  useEffect(() => {
    if (unread) {
      setShowRule(true);
      return;
    }
    const timer = setTimeout(() => setShowRule(false), 150);
    return () => clearTimeout(timer);
  }, [unread]);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [editingPerson, setEditingPerson] = useState(false);
  const [editingText, setEditingText] = useState(false);
  const [text, setText] = useState(row.text);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [person, setPerson] = useState(peopleLabel(row.person));
  const [rejecting, setRejecting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [project, setProject] = useState(projects[0] || "");
  const approval = useLocalApprovalStore((state) =>
    Object.values(state.entries).find(
      (entry) => entry.messageId.startsWith(`todo-${row.id}-`) && entry.jobId === row.agent_job_id
    )
  );
  const receipt = useLocalApprovalStore((state) =>
    Object.values(state.receipts).find(
      (entry) => entry.messageId.startsWith(`todo-${row.id}-`) && entry.jobId === row.agent_job_id
    )
  );
  const effectiveStatus =
    receipt?.state === "failed" || receipt?.state === "cancelled" ? receipt.state : jobStatus;
  const inactiveJob = effectiveStatus === "failed" || effectiveStatus === "cancelled";
  const actionableJob = Boolean(effectiveStatus) && !inactiveJob;
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [localMenuOpen, setLocalMenuOpen] = useState(false);
  const isMenuOpen = menuOpen ?? localMenuOpen;
  const setMenuOpen = useCallback(
    (open: boolean) => {
      if (onMenuChange) onMenuChange(open);
      else setLocalMenuOpen(open);
    },
    [onMenuChange]
  );
  useEffect(() => {
    if (!isMenuOpen) return;
    const outside = (event: PointerEvent) => {
      if (!detailsRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [isMenuOpen, setMenuOpen]);
  const commitMenu = (action: () => void) => {
    action();
    setMenuOpen(false);
  };
  const rejectInputRef = useRef<HTMLInputElement>(null);
  const startReject = () => {
    setRejectReason("");
    setRejecting(true);
    setMenuOpen(false);
  };
  const now = new Date();
  const overdue = isOverdue(row, now);
  const snoozed = isSnoozed(row, now);
  const dateTone = todoDateTone(row, now);
  const today = row.due_date === localDate(now) && !overdue;
  const due = row.due_date ? new Date(`${row.due_date}T12:00:00`) : null;
  const locale = i18n.language;
  const wakeTime = snoozed
    ? new Intl.DateTimeFormat(locale, {
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(row.snoozed_until!))
    : null;
  // Compare calendar days, so daylight saving changes cannot lose a late day.
  const lateDays = due
    ? Math.round(
        (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
          Date.UTC(due.getFullYear(), due.getMonth(), due.getDate())) /
          86400000
      )
    : 0;
  const lateLabel = t("todos.daysLate", { count: lateDays });
  const fullDate = due
    ? new Intl.DateTimeFormat(locale, { dateStyle: "full" }).format(due)
    : undefined;
  let dateLabel = t("todos.setDate");
  let dateStatus: string | undefined;
  if (due) {
    const day = new Intl.DateTimeFormat(locale, { day: "numeric" }).format(due);
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" }).format(due);
    const month = new Intl.DateTimeFormat(locale, { month: "short" }).format(due);
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const sixDaysAway = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6);
    const numericDate = new Intl.DateTimeFormat(locale, {
      day: "2-digit",
      month: "2-digit",
    }).format(due);
    if (today) dateStatus = t("todos.groups.today");
    else if (row.due_date === localDate(tomorrow)) dateStatus = t("todos.tomorrow");
    if (dateStatus) dateLabel = boundedDateLabel(dateStatus, numericDate, "semantic");
    else if (row.due_date > localDate(now) && row.due_date <= localDate(sixDaysAway))
      dateLabel = boundedDateLabel(`${weekday} ${day}`, numericDate, "composed");
    else
      dateLabel = boundedDateLabel(
        `${day} ${month}${due.getFullYear() === now.getFullYear() ? "" : ` ${due.getFullYear()}`}`,
        numericDate,
        "composed"
      );
  }
  const dateDescription = due
    ? `${overdue ? `${lateLabel} · ` : dateStatus ? `${dateStatus} · ` : ""}${fullDate}`
    : undefined;
  const archived = row.status === "completed" || row.status === "rejected";
  const statusClass =
    row.status === "completed"
      ? "border-brand-solid/20 bg-brand-solid/10 text-primary"
      : row.status === "rejected"
        ? "border-red-solid/20 bg-red-solid/10 text-red-solid"
        : "border-hover bg-transparent text-transparent hover:border-brand-solid hover:text-primary focus-visible:outline-2 focus-visible:outline-brand-solid";
  const actionsOpen = isMenuOpen || snoozeOpen;
  const actionClass =
    "inline-flex items-center gap-[5px] whitespace-nowrap rounded-md px-2 py-1 text-[11.5px] leading-3 text-secondary hover:bg-surface-tertiary focus-visible:outline-2 focus-visible:outline-brand-solid";
  return (
    <article
      {...contactHandlers}
      tabIndex={0}
      title={dateDescription}
      data-overdue={overdue ? "true" : undefined}
      data-snoozed={snoozed ? "true" : undefined}
      className={`group relative grid min-h-[57px] grid-cols-[17px_minmax(0,1fr)_auto] items-center gap-[10px] border-t border-default/50 px-[26px] py-3 transition-colors duration-150 ease-out hover:bg-surface-tertiary/30 focus-within:bg-surface-tertiary/30 focus-visible:outline-2 focus-visible:outline-brand-solid motion-reduce:transition-none ${archived ? "opacity-60" : ""}`}
    >
      {showRule && (
        <span
          data-todo-unread-rule
          aria-hidden="true"
          className={`pointer-events-none absolute -top-px bottom-0 start-0 w-[2px] bg-brand-solid transition-opacity duration-150 ease-out motion-reduce:transition-none ${unread ? "opacity-100" : "opacity-0"}`}
        />
      )}
      <button
        type="button"
        disabled={archived}
        onClick={() => onComplete(row)}
        aria-label={t(archived ? `todos.${row.status}` : "todos.complete")}
        title={row.status === "rejected" ? row.rejected_reason || undefined : undefined}
        className={`grid size-[17px] shrink-0 place-items-center rounded-full border ${statusClass}`}
      >
        {row.status === "completed" && <Check size={13} />}
        {row.status === "rejected" && <X size={13} />}
      </button>
      <div className="min-w-0">
        {editingText ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (text.trim()) {
                onText?.(row, text.trim());
                setEditingText(false);
              }
            }}
          >
            <TodoMentionInput
              value={text}
              onChange={setText}
              inputRef={textRef}
              label={t("todos.editText")}
              rows={2}
              autoFocus
              onEscape={() => setEditingText(false)}
              onEnter={() => textRef.current?.form?.requestSubmit()}
              className="w-full resize-y rounded border border-default bg-surface-primary px-2 py-1 text-sm"
            />
            <button type="submit" className="text-sm text-primary">
              {t("todos.save")}
            </button>
          </form>
        ) : (
          <div className="whitespace-pre-wrap break-words text-[13.5px] font-medium leading-4 text-primary">
            {renderTodoText(row.text)}
          </div>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-[14px] text-secondary">
          {row.person && (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-primary px-2 py-[3px] text-primary">
              <span
                aria-hidden="true"
                className="grid size-[14px] place-items-center rounded-full bg-border-default text-[9px] font-bold"
              >
                {peopleLabel(row.person).charAt(0).toUpperCase()}
              </span>
              {peopleLabel(row.person)}
            </span>
          )}
          {row.mention_count > 1 && (
            <span>{t("todos.saidCount", { count: row.mention_count })}</span>
          )}
          {Boolean(row.date_move_count) && (
            <span>{t("todos.dateMoved", { count: row.date_move_count })}</span>
          )}
          {row.status === "proposed" && <span>{t("todos.proposed")}</span>}
          {archived && (
            <>
              <span className="rounded-full bg-surface-tertiary px-[7px] py-0.5 text-[11px] text-secondary">
                {t("todos.archiveLabel")}
              </span>
              <span>{t(`todos.${row.status}`)}</span>
            </>
          )}
          {row.source === "agent" && row.source_agent && (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-tertiary px-[7px] py-0.5 text-secondary">
              <span
                aria-hidden="true"
                className="size-[7px] rotate-45 rounded-[2px] bg-agent-brand"
              />
              {row.source_agent}
            </span>
          )}
          {row.agent_job_id &&
            (!actionableJob ? (
              <span
                title={
                  inactiveJob
                    ? t(
                        effectiveStatus === "cancelled"
                          ? "todos.handoffCancelled"
                          : "todos.handoffFailed"
                      )
                    : undefined
                }
                className="rounded-full bg-surface-tertiary px-[7px] py-0.5 text-secondary opacity-70"
              >
                {t("todos.handedOff")}
              </span>
            ) : (
              <button
                type="button"
                title={t("todos.openAgentJob")}
                onClick={() => onOpenAgentJob?.(row.agent_job_id!)}
                className="rounded-full bg-surface-tertiary px-[7px] py-0.5 text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-brand-solid"
              >
                {t("todos.handedOff")}
              </button>
            ))}
          {row.source_removed ? (
            <span>{t("todos.sourceRemoved")}</span>
          ) : (
            row.source_note_id && (
              <button
                type="button"
                onClick={() => onOpenNote(Number(row.source_note_id))}
                className="hover:underline focus-visible:underline underline-offset-2"
              >
                {row.source_note_title || t("todos.sourceMeeting")}
              </button>
            )
          )}
          {snoozed && <span>· {t("todos.snoozedUntil", { time: wakeTime })}</span>}
        </div>
        {editingPerson && (
          <form
            className="mt-2 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              onPerson(row, person.trim() || null);
              setEditingPerson(false);
            }}
          >
            <TodoPersonPicker
              value={person}
              onChange={setPerson}
              onSelect={(value) => {
                onPerson(row, value.trim() || null);
                setEditingPerson(false);
              }}
              onCancel={() => setEditingPerson(false)}
            />
          </form>
        )}
        {rejecting && (
          <form
            className="mt-2 flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              onReject(row, rejectReason || null);
              setRejecting(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setRejecting(false);
              } else if (event.key === "Enter" && event.target === rejectInputRef.current) {
                event.preventDefault();
                event.currentTarget.requestSubmit();
              }
            }}
          >
            <input
              dir="auto"
              ref={rejectInputRef}
              autoFocus
              aria-label={t("todos.rejectReason")}
              placeholder={t("todos.rejectReason")}
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
              className="min-w-0 flex-1 rounded border border-default bg-surface-primary px-2 py-1 text-sm"
            />
            <button type="submit" className="text-sm text-red-solid">
              {t("todos.reject")}
            </button>
            <button
              type="button"
              onClick={() => setRejecting(false)}
              className="text-sm text-secondary hover:text-primary"
            >
              {t("common.cancel")}
            </button>
          </form>
        )}
        {approval && (
          <div className="mt-2">
            <LocalApprovalCard entry={approval} compact />
          </div>
        )}
        {row.quote && (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            className="mt-1 text-xs text-secondary underline underline-offset-2"
          >
            {expanded ? t("todos.hideQuote") : t("todos.showQuote")}
          </button>
        )}
        {expanded && row.quote && (
          <blockquote className="mt-2 border-s border-default ps-3 text-sm text-secondary">
            “{row.quote}”
          </blockquote>
        )}
      </div>
      <div data-todo-date-column className="grid items-center justify-items-end justify-self-end">
        <span
          data-todo-date
          title={dateDescription}
          aria-label={dateDescription}
          className={`col-start-1 row-start-1 items-center gap-1.5 whitespace-nowrap text-xs leading-[14px] tabular-nums ${actionsOpen ? "hidden" : "inline-flex group-hover:hidden group-focus-within:hidden"} ${dateTone === "parked" ? "text-amber-solid dark:text-[color:color-mix(in_srgb,var(--color-amber-solid)_80%,var(--color-text-primary))]" : dateTone === "late" ? "text-red-solid dark:text-[color:color-mix(in_srgb,var(--color-red-solid)_80%,var(--color-text-primary))]" : dateTone === "soon" ? "text-brand" : row.due_date ? "text-secondary dark:text-primary/80" : "text-secondary"}`}
        >
          {row.due_date && (
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${dateTone === "parked" ? "bg-amber-solid" : dateTone === "late" ? "bg-red-solid" : dateTone === "soon" ? "bg-brand-solid" : "bg-text-secondary/50"}`}
            />
          )}
          {overdue ? lateLabel : dateLabel}
        </span>
        <div
          data-todo-actions
          role="group"
          aria-label={t("todos.actions")}
          className={`col-start-1 row-start-1 inline-flex items-center gap-0.5 rounded-lg border border-hover/60 bg-surface-tertiary/50 p-0.5 transition-none ${actionsOpen ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"}`}
        >
          {!archived && (
            <button type="button" className={actionClass} onClick={() => onComplete(row)}>
              <Check size={12} aria-hidden="true" />
              {t("todos.complete")}
            </button>
          )}
          {!archived &&
            !snoozed &&
            onSnooze &&
            (row.due_date ? (
              <TodoSnooze
                lateLabel={overdue ? lateLabel : undefined}
                onOpenChange={setSnoozeOpen}
                onSnooze={(until) => onSnooze(row, until)}
              />
            ) : (
              // Reserve the translated action's exact width without a control or focus stop.
              <span
                aria-hidden="true"
                data-label={t("todos.snooze")}
                className={`invisible after:content-[attr(data-label)] ${actionClass}`}
              >
                <span className="size-3" />
              </span>
            ))}
          {!archived && (
            <button type="button" className={actionClass} onClick={startReject}>
              <X size={12} aria-hidden="true" />
              {t("todos.reject")}
            </button>
          )}
          <details
            ref={detailsRef}
            className="relative border-s border-hover/60 text-xs"
            open={isMenuOpen}
          >
            <summary
              tabIndex={0}
              onClick={(event) => {
                event.preventDefault();
                setMenuOpen(!isMenuOpen);
              }}
              aria-label={t("todos.actions")}
              className="list-none cursor-pointer rounded-md px-2 py-1 text-secondary hover:bg-surface-tertiary focus-visible:outline-2 focus-visible:outline-brand-solid"
            >
              <MoreHorizontal size={12} aria-hidden="true" />
            </summary>
            <div className="absolute end-0 z-20 mt-1 w-64 rounded-lg border border-default bg-surface-primary p-1 shadow-lg text-sm">
              {confirmingDelete ? (
                <div className="space-y-2 p-2">
                  <p className="text-xs text-primary">{t("todos.deleteConfirm")}</p>
                  <button
                    type="button"
                    className="block w-full rounded px-2 py-1.5 text-start text-red-solid hover:bg-surface-secondary"
                    onClick={() => {
                      setConfirmingDelete(false);
                      commitMenu(() => onDelete?.(row));
                    }}
                  >
                    {t("todos.deletePermanently")}
                  </button>
                  <button
                    type="button"
                    className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary"
                    onClick={() => setConfirmingDelete(false)}
                  >
                    {t("common.cancel")}
                  </button>
                </div>
              ) : (
                <>
                  {onText && (
                    <button
                      className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary"
                      onClick={() => {
                        commitMenu(() => {
                          setText(row.text);
                          setEditingText(true);
                        });
                      }}
                      type="button"
                    >
                      {t("todos.editText")}
                    </button>
                  )}
                  <button
                    className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary"
                    onClick={() => {
                      commitMenu(() => {
                        setPerson(peopleLabel(row.person));
                        setEditingPerson(true);
                      });
                    }}
                    type="button"
                  >
                    {t("todos.editPerson")}
                  </button>
                  <input
                    dir="ltr"
                    type="date"
                    aria-label={t("todos.pickDate")}
                    value={row.due_date || ""}
                    onChange={(event) => {
                      const date = event.target.value;
                      commitMenu(() =>
                        onDue(row, date ? { action: "pick", date } : { action: "clear" })
                      );
                    }}
                    className="w-full rounded px-2 py-1.5 text-primary"
                  />
                  <button
                    className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary"
                    onClick={() => commitMenu(() => onDue(row, { action: "push" }))}
                    type="button"
                  >
                    {t("todos.pushDay")}
                  </button>
                  {!archived && projects.length > 0 && (!row.agent_job_id || inactiveJob) && (
                    <div className="border-t border-default pt-1">
                      {projects.length > 1 && (
                        <label className="block px-2 py-1 text-xs text-secondary">
                          {t("todos.agentProject")}
                          <select
                            aria-label={t("todos.agentProject")}
                            className="mt-1 w-full rounded border border-default bg-surface-primary px-1 py-1 text-primary"
                            value={projects.includes(project) ? project : projects[0]}
                            onChange={(event) => setProject(event.target.value)}
                          >
                            {projects.map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <button
                        className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary disabled:opacity-50"
                        disabled={preparing}
                        onClick={() => {
                          commitMenu(() =>
                            onHandoff?.(row, projects.includes(project) ? project : projects[0])
                          );
                        }}
                        type="button"
                      >
                        {t("todos.sendToAgent")}
                      </button>
                    </div>
                  )}
                  {!archived && (
                    <button
                      className="block w-full rounded px-2 py-1.5 text-start hover:bg-surface-secondary"
                      onClick={() => commitMenu(() => onComplete(row))}
                      type="button"
                    >
                      {t("todos.complete")}
                    </button>
                  )}
                  {!archived && (
                    <button
                      className="block w-full rounded px-2 py-1.5 text-start text-red-solid hover:bg-surface-secondary"
                      onClick={startReject}
                      type="button"
                    >
                      {t("todos.reject")}
                    </button>
                  )}
                  {debugEnabled && (
                    <button
                      className="block w-full rounded px-2 py-1.5 text-start text-red-solid hover:bg-surface-secondary"
                      onClick={() => setConfirmingDelete(true)}
                      type="button"
                    >
                      {t("todos.delete")}
                    </button>
                  )}
                </>
              )}
            </div>
          </details>
        </div>
      </div>
    </article>
  );
}
