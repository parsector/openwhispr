import React, { useEffect } from "react";
import { Gift, Settings, HelpCircle } from "./icons";
import logoIcon from "../assets/icon.png";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import SupportDropdown from "./ui/SupportDropdown";
import WorkspaceSwitcher from "./WorkspaceSwitcher";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
import { useTodosStore } from "../stores/todosStore";
import { subscribeNoteReads, useNoteReadStore } from "../stores/noteReadStore";

export type { ControlPanelView };

const rowIconClass =
  "shrink-0 text-foreground/70 group-hover:text-foreground/90 dark:text-foreground/65 dark:group-hover:text-foreground/85 transition-colors duration-150";
const rowLabelClass =
  "text-[13px] text-foreground/90 group-hover:text-foreground dark:text-foreground/85 dark:group-hover:text-foreground transition-colors duration-150";
const rowButtonClass =
  "group flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md text-start outline-none hover:bg-foreground/4 dark:hover:bg-white/4 focus-visible:ring-1 focus-visible:ring-primary/30 transition-colors duration-150";

interface ControlPanelSidebarProps {
  activeView: ControlPanelView;
  chatNeedsAttention?: boolean;
  onViewChange: (view: ControlPanelView) => void;
  onOpenSettings: () => void;
  onOpenReferrals?: () => void;
  isOverLimit?: boolean;
  isSignedIn?: boolean;
  updateAction?: React.ReactNode;
  /** False while another modal (Settings) is open, so the workspace intro waits. */
  workspaceIntroAllowed?: boolean;
}

export default function ControlPanelSidebar({
  activeView,
  chatNeedsAttention = false,
  onViewChange,
  onOpenSettings,
  onOpenReferrals,
  isOverLimit,
  isSignedIn,
  updateAction,
  workspaceIntroAllowed = false,
}: ControlPanelSidebarProps) {
  const { t } = useTranslation();

  const showLimitBanner = Boolean(isSignedIn) && Boolean(isOverLimit);

  const navItems = useControlPanelNavItems();
  const routineUnread = useNoteReadStore((state) => state.routines);
  const notesUnread = useNoteReadStore((state) => state.notes);
  const overdueCount = useTodosStore((state) => state.overdueCount);
  const refreshTodos = useTodosStore((state) => state.refresh);
  useEffect(() => {
    void refreshTodos();
    return window.electronAPI?.onCommitmentsUpdated?.(refreshTodos);
  }, [refreshTodos]);
  useEffect(subscribeNoteReads, []);

  return (
    <div className="w-48 h-full shrink-0 flex flex-col bg-surface-window">
      <div
        className="w-full h-10 shrink-0"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      />

      <nav className="flex flex-col gap-0.5 px-2 pt-2 pb-2">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeView === item.id;

          return (
            <button
              key={item.id}
              onClick={() => onViewChange(item.id)}
              className={cn(
                "group relative flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md outline-none transition-colors duration-150 text-start",
                "focus-visible:ring-1 focus-visible:ring-primary/30",
                isActive
                  ? "bg-primary/8 dark:bg-primary/10"
                  : "hover:bg-foreground/4 dark:hover:bg-white/4 active:bg-foreground/6"
              )}
            >
              <Icon
                size={16}
                className={cn(
                  "shrink-0 transition-colors duration-150",
                  isActive
                    ? "text-primary"
                    : "text-foreground/70 group-hover:text-foreground/90 dark:text-foreground/65 dark:group-hover:text-foreground/85"
                )}
              />
              <span
                className={cn(
                  "text-[13px] transition-colors duration-150",
                  isActive
                    ? "text-foreground font-medium"
                    : "text-foreground/90 group-hover:text-foreground dark:text-foreground/85 dark:group-hover:text-foreground"
                )}
              >
                {item.label}
              </span>
              {item.id === "chat" && chatNeedsAttention && (
                <span
                  role="status"
                  aria-label={t("agentWindow.waitingForAnswer")}
                  title={t("agentWindow.waitingForAnswer")}
                  className="ms-auto size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
              {item.id === "personal-notes" && notesUnread > 0 && (
                <span className="ms-auto rounded-full bg-badge-primary px-1.5 text-[10px] text-badge-primary-foreground">
                  {notesUnread}
                </span>
              )}
              {item.id === "routines" && routineUnread > 0 && (
                <span className="ms-auto rounded-full bg-surface-3 px-1.5 text-[10px] text-badge-muted-foreground">
                  {routineUnread}
                </span>
              )}
              {item.id === "todos" && overdueCount > 0 && (
                <span className="ms-auto rounded-full bg-[color:color-mix(in_srgb,var(--color-destructive)_9%,var(--color-background))] px-1.5 text-[10px] font-semibold text-destructive">
                  {overdueCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex-1" />

      {showLimitBanner && (
        <div className="px-2 pb-2">
          <div className="rounded-lg border border-destructive/25 bg-destructive/5 dark:bg-destructive/10 p-3">
            <div className="flex flex-col items-center text-center">
              <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2" />
              <p className="text-xs font-medium text-foreground mb-0.5">
                {t("sidebar.limitReached")}
              </p>
              <p className="text-[11px] leading-snug text-muted-foreground mb-2.5">
                {t("sidebar.limitReachedDescription")}
              </p>
              <p className="text-[11px] text-muted-foreground">{t("common.unavailableInBuild")}</p>
            </div>
          </div>
        </div>
      )}

      <div className="px-2 pb-2 space-y-0.5">
        {updateAction && (
          <div className="px-1 pb-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
            {updateAction}
          </div>
        )}

        {isSignedIn && onOpenReferrals && (
          <button
            onClick={onOpenReferrals}
            aria-label={t("sidebar.referral")}
            className={rowButtonClass}
          >
            <Gift size={16} className={rowIconClass} />
            <span className={rowLabelClass}>{t("sidebar.referral")}</span>
          </button>
        )}

        <button
          onClick={onOpenSettings}
          aria-label={t("sidebar.settings")}
          className={rowButtonClass}
        >
          <Settings size={16} className={rowIconClass} />
          <span className={rowLabelClass}>{t("sidebar.settings")}</span>
        </button>

        <SupportDropdown
          trigger={
            <button aria-label={t("sidebar.support")} className={rowButtonClass}>
              <HelpCircle size={16} className={rowIconClass} />
              <span className={rowLabelClass}>{t("sidebar.support")}</span>
            </button>
          }
        />

        <div className="pt-1">
          <WorkspaceSwitcher introAllowed={workspaceIntroAllowed} />
        </div>
      </div>
    </div>
  );
}
