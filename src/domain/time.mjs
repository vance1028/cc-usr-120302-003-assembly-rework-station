// 场景时间与观测区间工具。所有时间均为“场景基准之后的毫秒”，
// 区间统一左闭右开；null/缺省终点表示未报告终点。

export function toMs(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`时间必须是非负安全整数，收到：${String(value)}`);
  }
  return n;
}

/**
 * 归一化观测区间。
 * 支持：[start, end]、{startMs,endMs} / {start,end}、单个 observedAtMs（点区间）。
 */
export function normalizeInterval(range, observedAtMs) {
  if (Array.isArray(range)) {
    const start = toMs(range[0], toMs(observedAtMs, 0));
    const end = range[1] === null || range[1] === undefined ? null : toMs(range[1]);
    if (end !== null && end < start) throw new Error('观测区间终点早于起点');
    return { startMs: start, endMs: end };
  }
  if (range && typeof range === 'object') {
    const start = toMs(range.startMs ?? range.start, toMs(observedAtMs, 0));
    const rawEnd = range.endMs ?? range.end;
    const end = rawEnd === null || rawEnd === undefined ? null : toMs(rawEnd);
    if (end !== null && end < start) throw new Error('观测区间终点早于起点');
    return { startMs: start, endMs: end };
  }
  const t = toMs(observedAtMs, 0);
  return { startMs: t, endMs: t };
}

/** 左闭右开包含判断；end 为 null 时视为仅比较起点（开放区间）。 */
export function intervalContains(interval, t) {
  if (t < interval.startMs) return false;
  if (interval.endMs === null) return true;
  return t < interval.endMs;
}

/** 两个左闭右开区间是否重叠（点区间按零长度处理：[t,t) 不与任何区间重叠，故设备点时刻用 start 判定）。 */
export function intervalsOverlap(a, b) {
  const aEnd = a.endMs ?? a.startMs + 1;
  const bEnd = b.endMs ?? b.startMs + 1;
  return a.startMs < bEnd && b.startMs < aEnd;
}

/** 会话区间 [start, start+duration) 是否完整落在窗口 [winStart, winEnd) 内。 */
export function sessionFitsWindow(startMs, durationMs, winStartMs, winEndMs) {
  const end = startMs + durationMs;
  return Number.isSafeInteger(end) && startMs >= winStartMs && end <= winEndMs;
}

export function formatClock(ms) {
  return `T+${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s（${ms}ms）`;
}

export function formatInterval(iv) {
  if (!iv) return '未报告区间';
  return iv.endMs === null
    ? `[${iv.startMs}, ∞)`
    : `[${iv.startMs}, ${iv.endMs})`;
}
