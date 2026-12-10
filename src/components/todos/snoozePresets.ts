export function snoozePresets(now = new Date()) {
  const at = (days: number, hour: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  let saturday = at((6 - now.getDay() + 7) % 7, 10);
  if (saturday <= now) saturday = at(7, 10);
  const monday = at((1 - now.getDay() + 7) % 7 || 7, 9);
  return [
    ...(now <= at(0, 17) ? [{ key: "laterToday", until: at(0, 18) }] : []),
    { key: "tomorrow", until: at(1, 9) },
    { key: "weekend", until: saturday },
    { key: "nextWeek", until: monday },
  ];
}
