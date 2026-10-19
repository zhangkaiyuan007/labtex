// Small text formatters shared by the UI.

/** Elapsed time in the coarsest sensible unit: "12 秒", "3 分钟", "2 小时", "4 天". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

/** "张三、李四" or "张三、李四 等 5 人" (DESIGN §4.4 aria-label style). */
export function joinNames(names: readonly string[], shown = 2): string {
  if (names.length <= shown) return names.join('、');
  return `${names.slice(0, shown).join('、')} 等 ${names.length} 人`;
}
