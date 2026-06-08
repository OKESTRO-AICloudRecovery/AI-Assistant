// Carbon::diffForHumans 한국어 출력 흉내 — "13 seconds ago" 같은 영어 그대로 매칭.
// (원본 스크린샷 표기와 동일하도록 영어 출력으로 둔다.)
export function diffForHumans(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  const units: Array<[number, string]> = [
    [60, "second"],
    [60, "minute"],
    [24, "hour"],
    [30, "day"],
    [12, "month"],
    [Number.POSITIVE_INFINITY, "year"],
  ];
  let value = seconds;
  let unit = "second";
  for (const [step, label] of units) {
    if (value < step) {
      unit = label;
      break;
    }
    value = Math.floor(value / step);
    unit = label;
  }
  const plural = value === 1 ? "" : "s";
  return `${value} ${unit}${plural} ago`;
}
