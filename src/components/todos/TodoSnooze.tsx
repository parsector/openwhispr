import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Clock } from "../icons";
import { snoozePresets } from "./snoozePresets";

export default function TodoSnooze({
  lateLabel,
  onSnooze,
  onOpenChange,
}: {
  lateLabel?: string;
  onOpenChange?: (open: boolean) => void;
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
        onOpenChange?.(value);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={
            lateLabel ? t("todos.snoozeLabel", { lateness: lateLabel }) : t("todos.snooze")
          }
          className="inline-flex items-center gap-[5px] whitespace-nowrap rounded-md px-2 py-1 text-[11.5px] leading-3 text-secondary hover:bg-surface-tertiary focus-visible:outline-2 focus-visible:outline-brand-solid"
        >
          <Clock size={12} aria-hidden="true" />
          {t("todos.snooze")}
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
                onOpenChange?.(false);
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
