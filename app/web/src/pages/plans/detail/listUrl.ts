/** Список планов живёт в «Идеях»: старый адрес /p/:pid/plans только перенаправляет туда. */
export function plansListUrl(pid: number): string {
  return `/ideas?project=${pid}`;
}
