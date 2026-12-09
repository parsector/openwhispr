export function delayUntilNextLocalMidnight(now = new Date()): number {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return midnight.getTime() - now.getTime();
}

/** Refresh at each local midnight; late timers schedule from the current day. */
export function scheduleLocalMidnight(refresh: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      refresh();
      schedule();
    }, delayUntilNextLocalMidnight());
  };
  schedule();
  return () => clearTimeout(timer);
}
