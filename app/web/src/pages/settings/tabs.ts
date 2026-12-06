import type { LucideIcon } from "lucide-react";
import {
  BatteryMediumIcon,
  BellIcon,
  BotIcon,
  CpuIcon,
  DatabaseBackupIcon,
  GaugeIcon,
  KeyRoundIcon,
  ScrollTextIcon,
  SparklesIcon,
  StarIcon,
  UsersIcon,
  UserRoundCogIcon,
} from "lucide-react";

export interface SettingsTab {
  /** Ключ вкладки в адресе `/settings/<id>`. */
  id: string;
  label: string;
  /** Адрес страницы вкладки — прежний адрес раздела. */
  to: string;
  icon: LucideIcon;
  /** Открыта ли вкладка на адресе `pathname`. */
  active: (pathname: string) => boolean;
  /** Вкладка только для владельца (SPR-46): человеку со своим входом её не показывают. */
  owner?: true;
  /** Группа в левой колонке «Настроек». */
  group: SettingsGroup;
}

/** Группы «Настроек» по порядку: кто делает работу, как она идёт, кому открыт доступ, служебное. */
export const SETTINGS_GROUPS = [
  { id: "ai", label: "Исполнители ИИ" },
  { id: "work", label: "Работа" },
  { id: "access", label: "Доступ" },
  { id: "system", label: "Система" },
] as const;

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]["id"];

const under = (to: string) => (p: string) => p === to || p.startsWith(to + "/");

/** Общий адрес «Настроек»: открывает первую вкладку. */
export const SETTINGS_URL = "/settings";

/**
 * Вкладки «Настроек» по порядку. Каждая вкладка — прежняя страница по прежнему адресу
 * (`/roles`, `/models`, …): старые ссылки и закладки работают как раньше.
 */
export const SETTINGS_TABS: SettingsTab[] = [
  { id: "roles", label: "Роли", to: "/roles", icon: UsersIcon, active: under("/roles"), group: "ai" },
  { id: "agents", label: "Шаблоны агентов", to: "/agents", icon: BotIcon, active: under("/agents"), group: "ai" },
  { id: "models", label: "Модели", to: "/models", icon: SparklesIcon, active: under("/models"), group: "ai" },
  { id: "routing", label: "Выбор модели", to: "/routing", icon: GaugeIcon, active: under("/routing"), group: "ai" },
  { id: "engines", label: "Движки", to: "/engines", icon: CpuIcon, active: under("/engines"), group: "ai" },
  { id: "limits", label: "Лимиты", to: "/limits", icon: BatteryMediumIcon, active: under("/limits"), group: "work" },
  // `/notifications/all` — лента уведомлений, а не настройка
  { id: "notifications", label: "Уведомления", to: "/notifications", icon: BellIcon, active: (p) => p === "/notifications", group: "work" },
  { id: "people", label: "Люди", to: "/people", icon: UserRoundCogIcon, active: under("/people"), owner: true, group: "access" },
  { id: "mcp", label: "Внешние ИИ", to: "/mcp-keys", icon: KeyRoundIcon, active: under("/mcp-keys"), group: "access" },
  { id: "backup", label: "Резервная копия", to: "/backup", icon: DatabaseBackupIcon, active: under("/backup"), group: "system" },
  { id: "audit", label: "Журнал", to: "/audit", icon: ScrollTextIcon, active: under("/audit"), group: "system" },
  { id: "ratings", label: "Рейтинг", to: "/ratings", icon: StarIcon, active: under("/ratings"), group: "system" },
];

/** Вкладки, видимые сейчас: вкладки владельца (`owner`) — только ему. */
export function visibleSettingsTabs(owner: boolean): SettingsTab[] {
  return SETTINGS_TABS.filter((t) => owner || !t.owner);
}

/** Открыта ли сейчас какая-нибудь вкладка «Настроек» (или сам `/settings`). */
export function settingsActive(pathname: string): boolean {
  return under(SETTINGS_URL)(pathname) || SETTINGS_TABS.some((t) => t.active(pathname));
}

/** Адрес вкладки по ключу из `/settings/<id>`; неизвестный ключ — `null`. */
export function settingsTabUrl(id: string | undefined): string | null {
  if (id === undefined) return (SETTINGS_TABS[0] as SettingsTab).to;
  return SETTINGS_TABS.find((t) => t.id === id)?.to ?? null;
}
