import { createContext, useContext, type MouseEvent } from "react";
import { useLocation, useNavigate, type Location } from "react-router";

// History state survives F5; this token deliberately does not.
const session = Math.random().toString(36);
/** `reply` — панель открыта кнопкой «Ответить»: поле ответа сразу развёрнуто. */
export type PanelState = { background: Location; panelSession: string; origin: string; reply?: boolean };
export const PanelNavigation = createContext<PanelState | null>(null);
/** Фон панели: доска, главная («Ждёт меня»), «Сегодня», «Проект», рабочий документ или чат проекта. */
const BACKGROUND = /^(\/|\/board|\/p\/\d+(?:\/overview|\/docs\/\d+|\/c\/\d+)?|\/today(?:\/\d{4}-\d{2}-\d{2})?)$/;
export function panelState(state: PanelState | null): PanelState | null {
  return state?.panelSession === session && BACKGROUND.test(state.background?.pathname) ? state : null;
}

/** Состояние перехода для ссылки `<Link to={url} state={…}>`: задача откроется панелью поверх текущей страницы. */
export function useTaskPanelState() {
  const location = useLocation();
  const current = useContext(PanelNavigation);
  return (url: string, reply?: boolean): PanelState => ({
    ...(current ?? { background: location, panelSession: session, origin: url }),
    reply: reply || undefined,
  });
}

export function useOpenTaskPanel() {
  const navigate = useNavigate();
  const current = useContext(PanelNavigation);
  const state = useTaskPanelState();
  return (url: string, reply?: boolean) => navigate(url, { replace: !!current, state: state(url, reply) });
}

/**
 * Обработчик `onClickCapture` для списка: обычный клик по ссылке на задачу открывает панель.
 * Средняя кнопка, Cmd/Ctrl/Shift/Alt+клик и `target="_blank"` остаются за браузером — полная страница в новой вкладке.
 */
export function useTaskPanelClick() {
  const open = useOpenTaskPanel();
  return (e: MouseEvent<HTMLElement>) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>("a[href]");
    if (!link || !/^\/p\/\d+\/tasks\/[^/]+$/.test(link.pathname)) return;
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.target === "_blank") return;
    e.preventDefault();
    open(link.pathname + link.search + link.hash);
  };
}
