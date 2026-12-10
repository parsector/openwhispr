import { useEffect, useRef } from "react";
import type { Commitment } from "../../types/electron";
import { isUnread } from "../../helpers/commitments/unread";
import { useTodosStore } from "../../stores/todosStore";

export function useTodoSeen(row: Commitment) {
  const markSeen = useTodosStore((state) => state.markSeen);
  const unread = isUnread(row);
  const contact = useRef({ pointer: false, focus: false });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef(false);
  const acknowledged = useRef(false);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => {
    if (!unread) cancel();
    return cancel;
  }, [row.id, unread]);

  const touch = (kind: "pointer" | "focus", active: boolean) => {
    contact.current[kind] = active;
    if (!contact.current.pointer && !contact.current.focus) {
      cancel();
    } else if (unread && !acknowledged.current && !pending.current && timer.current === null) {
      timer.current = setTimeout(() => {
        timer.current = null;
        pending.current = true;
        void markSeen(row.id).then((saved) => {
          acknowledged.current = saved;
          pending.current = false;
        });
      }, 300);
    }
  };
  return {
    onPointerEnter: () => touch("pointer", true),
    onPointerLeave: () => touch("pointer", false),
    onFocus: () => touch("focus", true),
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) touch("focus", false);
    },
  };
}
