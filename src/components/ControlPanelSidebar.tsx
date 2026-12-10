import React, { useEffect } from "react";
import { useStore } from "zustand";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { Gift, Settings, HelpCircle, Clock } from "./icons";
import logoIcon from "../assets/icon.png";
import githubMark from "../assets/icons/github.svg";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import SupportDropdown from "./ui/SupportDropdown";
import WorkspaceSwitcher from "./WorkspaceSwitcher";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
import { useTodosStore } from "../stores/todosStore";
import { subscribeNoteReads, useNoteReadStore } from "../stores/noteReadStore";
import { scheduleLocalMidnight } from "../utils/localMidnight";
import { scheduleSnoozeExpiry } from "../utils/snoozeExpiry";

export type { ControlPanelView };

const rowIconClass =
  "shrink-0 text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85 transition-colors duration-150";
const rowLabelClass =
  "text-[13px] text-primary/90 group-hover:text-primary dark:text-primary/85 transition-colors duration-150";
const rowButtonClass =
  "group flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md text-start outline-none hover:bg-text-primary/4 focus-visible:ring-1 focus-visible:ring-brand-solid/30 transition-colors duration-150";

interface ControlPanelSidebarProps {
  activeView: ControlPanelView;
  chatNeedsAttention?: boolean;
  onViewChange: (view: ControlPanelView) => void;
  onOpenSettings: () => void;
  onOpenHelp: () => void;
  onOpenReferrals?: () => void;
  isOverLimit?: boolean;
  isSignedIn?: boolean;
  updateAction?: React.ReactNode;
  settingsNavigation: SettingsNavigationStore;
  /** False when the layout has no room for it; the intro also waits while Settings is open. */
  workspaceIntroAllowed?: boolean;
  joinableCount?: number;
  actionableJoinableCount?: number;
  onOpenJoinWorkspaces?: () => void;
}

export default function ControlPanelSidebar({
  activeView,
  chatNeedsAttention = false,
  onViewChange,
  onOpenSettings,
  onOpenHelp,
  onOpenReferrals,
  isOverLimit,
  isSignedIn,
  updateAction,
  settingsNavigation,
  workspaceIntroAllowed = false,
  joinableCount = 0,
  actionableJoinableCount = 0,
  onOpenJoinWorkspaces,
}: ControlPanelSidebarProps) {
  const { t } = useTranslation();
  const settingsOpen = useStore(settingsNavigation, (state) => state.section !== null);

  const showLimitBanner = Boolean(isSignedIn) && Boolean(isOverLimit);

  const navItems = useControlPanelNavItems();
  const routineUnread = useNoteReadStore((state) => state.routines);
  const notesUnread = useNoteReadStore((state) => state.notes);
  const todoRows = useTodosStore((state) => state.rows);
  const overdueCount = useTodosStore((state) => state.overdueCount);
  const unreadCount = useTodosStore((state) => state.unreadCount);
  const refreshTodos = useTodosStore((state) => state.refresh);
  useEffect(() => {
    void refreshTodos();
    return window.electronAPI?.onCommitmentsUpdated?.(refreshTodos);
  }, [refreshTodos]);
  useEffect(() => scheduleLocalMidnight(refreshTodos), [refreshTodos]);
  useEffect(() => scheduleSnoozeExpiry(todoRows, refreshTodos), [todoRows, refreshTodos]);
  useEffect(subscribeNoteReads, []);

  return (
    <div className="w-48 h-full shrink-0 flex flex-col bg-surface-secondary">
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
                "focus-visible:ring-1 focus-visible:ring-brand-solid/30",
                isActive
                  ? "bg-brand-solid/8 dark:bg-brand-solid/10"
                  : "hover:bg-text-primary/4 active:bg-text-primary/6"
              )}
            >
              <Icon
                size={16}
                className={cn(
                  "shrink-0 transition-colors duration-150",
                  isActive
                    ? "text-brand-solid"
                    : "text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85"
                )}
              />
              <span
                className={cn(
                  "text-[13px] transition-colors duration-150",
                  isActive
                    ? "text-primary font-medium"
                    : "text-primary/90 group-hover:text-primary dark:text-primary/85"
                )}
              >
                {item.label}
              </span>
              {item.id === "chat" && chatNeedsAttention && (
                <span
                  role="status"
                  aria-label={t("agentWindow.waitingForAnswer")}
                  title={t("agentWindow.waitingForAnswer")}
                  className="ms-auto size-1.5 shrink-0 rounded-full bg-brand-solid"
                />
              )}
              {item.id === "personal-notes" && notesUnread > 0 && (
                <span className="ms-auto rounded-full bg-badge-primary px-1.5 text-[10px] text-badge-primary-foreground">
                  {notesUnread}
                </span>
              )}
              {item.id === "routines" && routineUnread > 0 && (
                <span className="ms-auto rounded-full bg-surface-tertiary px-1.5 text-[10px] text-badge-muted-foreground">
                  {routineUnread}
                </span>
              )}
              {item.id === "todos" && (unreadCount > 0 || overdueCount > 0) && (
                <span className="ms-auto flex items-center gap-1">
                  {unreadCount > 0 && (
                    <span
                      data-todo-unread-count
                      className="rounded-full bg-brand-solid/10 px-1.5 text-[10px] font-semibold text-brand-solid tabular-nums"
                    >
                      {unreadCount}
                    </span>
                  )}
                  {overdueCount > 0 && (
                    <span
                      data-todo-overdue-count
                      className="inline-flex items-center gap-0.5 rounded-full bg-[color:color-mix(in_srgb,var(--color-red-solid)_9%,var(--color-surface-primary))] px-1.5 text-[10px] font-semibold text-red-solid tabular-nums"
                    >
                      <Clock size={10} aria-hidden="true" />
                      {overdueCount}
                    </span>
                  )}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex-1" />

      {showLimitBanner && (
        <div className="px-2 pb-2">
          <div className="rounded-lg border border-red-solid/25 bg-red-solid/5 dark:bg-red-solid/10 p-3">
            <div className="flex flex-col items-center text-center">
              <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2" />
              <p className="text-xs font-medium text-primary mb-0.5">{t("sidebar.limitReached")}</p>
              <p className="text-[11px] leading-snug text-secondary mb-2.5">
                {t("sidebar.limitReachedDescription")}
              </p>
              <p className="text-[11px] text-secondary">{t("common.unavailableInBuild")}</p>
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

        <button onClick={onOpenHelp} aria-label={t("sidebar.getHelp")} className={rowButtonClass}>
          <HelpCircle size={16} className={rowIconClass} />
          <span className={rowLabelClass}>{t("sidebar.getHelp")}</span>
        </button>

        <div className="pt-1">
          <WorkspaceSwitcher
            introAllowed={workspaceIntroAllowed && !settingsOpen}
            joinableCount={joinableCount}
            actionableJoinableCount={actionableJoinableCount}
            onOpenJoinWorkspaces={onOpenJoinWorkspaces}
          />
        </div>
      </div>
    </div>
  );
}
