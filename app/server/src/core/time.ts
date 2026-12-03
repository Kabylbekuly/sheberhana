function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function nowMinute(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function nowSecond(d: Date = new Date()): string {
  return `${nowMinute(d)}:${pad(d.getSeconds())}`;
}
