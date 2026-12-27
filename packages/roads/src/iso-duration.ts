/** A positive span in milliseconds as an ISO 8601 duration of days, hours, minutes and seconds. */
export function isoDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const [d, h, m, s] = [
    Math.floor(total / 86_400),
    Math.floor((total % 86_400) / 3_600),
    Math.floor((total % 3_600) / 60),
    total % 60,
  ];
  const time = `${h ? `${h}H` : ""}${m ? `${m}M` : ""}${s ? `${s}S` : ""}`;
  return `P${d ? `${d}D` : ""}${time ? `T${time}` : ""}`;
}
