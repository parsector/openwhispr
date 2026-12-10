import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { snoozePresets } from "./snoozePresets";

export default function TodoSnooze({
  lateLabel,
  onSnooze,
}: {
  lateLabel: string;
  onSnooze: (until: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(() => new Date());
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setNow(new Date());
        setError(false);
        setOpen(value);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("todos.snoozeLabel", { lateness: lateLabel })}
          className="group/snooze relative grid min-h-5 w-full items-center rounded-full text-[10px] focus-visible:outline-2 focus-visible:outline-brand-solid"
        >
          <span
            aria-hidden="true"
            className={`col-start-1 row-start-1 text-red-solid ${open ? "invisible" : "group-hover:invisible group-focus-within:invisible group-focus-visible/snooze:invisible"}`}
          >
            {lateLabel}
          </span>
          <span
            aria-hidden="true"
            className={`col-start-1 row-start-1 rounded-full bg-amber-solid/10 px-2 py-px text-amber-solid dark:text-[color:color-mix(in_srgb,var(--color-amber-solid)_80%,var(--color-text-primary))] ${open ? "visible" : "invisible group-hover:visible group-focus-within:visible group-focus-visible/snooze:visible"}`}
          >
            {t("todos.snooze")}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="min-w-0 w-60 p-1" aria-label={t("todos.snooze")}>
        {snoozePresets(now).map(({ key, until }) => (
          <button
            type="button"
            key={key}
            disabled={saving}
            className="flex w-full items-center justify-between gap-3 rounded px-2 py-1.5 text-start text-xs hover:bg-surface-secondary focus-visible:outline-2 focus-visible:outline-brand-solid disabled:opacity-50"
            onClick={async () => {
              // A popover left open must never write an expired preset.
              const current = snoozePresets(new Date()).find((preset) => preset.key === key);
              if (!current) {
                setNow(new Date());
                return;
              }
              setSaving(true);
              setError(false);
              try {
                await onSnooze(current.until.toISOString());
                setOpen(false);
              } catch {
                setError(true);
              } finally {
                setSaving(false);
              }
            }}
          >
            <span>{t(`todos.snoozePresets.${key}`)}</span>
            <span className="shrink-0 text-secondary">
              {new Intl.DateTimeFormat(i18n.language, {
                weekday: "short",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
              }).format(until)}
            </span>
          </button>
        ))}
        {error && (
          <p role="alert" className="px-2 py-1 text-xs text-red-solid">
            {t("todos.snoozeError")}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
