/** 北京时间无夏令时，按 UTC+8 计算。 */

export type ShanghaiParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

export function shanghaiParts(ms: number): ShanghaiParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: num("year"),
    month: num("month"),
    day: num("day"),
    hour: num("hour"),
    minute: num("minute"),
  };
}

export function shanghaiDateKey(ms: number): string {
  const p = shanghaiParts(ms);
  const month = String(p.month).padStart(2, "0");
  const day = String(p.day).padStart(2, "0");
  return `${p.year}-${month}-${day}`;
}

export function shanghaiDayStart(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00+08:00`);
}

export function addShanghaiDays(dateKey: string, days: number): string {
  return shanghaiDateKey(shanghaiDayStart(dateKey) + days * 24 * 60 * 60 * 1000);
}

/** 当前时刻在北京时间的星期几（如「星期四」）。 */
export function shanghaiWeekday(ms: number): string {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", weekday: "long" }).format(new Date(ms));
}

/**
 * 从文本里提取确定性相对日词并换算成天偏移（今天=0、昨天=-1、明天=+1…）。
 * 只认写死的词；「上周/上个月」这类宽泛词返回 null，交给上层按需处理。
 */
export function relativeDayOffset(text: string): number | null {
  const match = text.match(/(大前天|前天|昨天|昨日|今天|今日|明天|后天)/);
  if (!match) return null;
  switch (match[1]) {
    case "大前天": return -3;
    case "前天": return -2;
    case "昨天":
    case "昨日": return -1;
    case "今天":
    case "今日": return 0;
    case "明天": return 1;
    case "后天": return 2;
    default: return null;
  }
}

export function isQuestionText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/[?？]\s*$/.test(t)) return true;
  // 「上次/和上次」开头的常是陈述（如「上次复诊医生说要复查血脂」），不当作问句；
  // 疑问词前缀与句尾问号才是可靠信号。
  return /^(怎么|为什么|是否|有没有|哪些|什么)/.test(t);
}
