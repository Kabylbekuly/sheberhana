import type { LucideIcon } from "lucide-react";
import { t } from "@/i18n";
import {
  BatteryMediumIcon,
  BellIcon,
  DatabaseBackupIcon,
  GaugeIcon,
  KeyRoundIcon,
  ScrollTextIcon,
  SparklesIcon,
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

/** Две основные группы и редкие настройки под раскрытием. */
export const SETTINGS_GROUPS = [
  { id: "ai", label: t("Исполнители ИИ") },
  { id: "work", label: t("Работа") },
  { id: "more", label: t("Дополнительно") },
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
  { id: "roles", label: t("Роли и агенты"), to: "/roles", icon: UsersIcon, active: (p) => under("/roles")(p) || under("/agents")(p), group: "ai" },
  { id: "models", label: t("Модели и движки"), to: "/models", icon: SparklesIcon, active: under("/models"), group: "ai" },
  { id: "routing", label: t("Выбор модели"), to: "/routing", icon: GaugeIcon, active: under("/routing"), group: "ai" },
  { id: "limits", label: t("Лимиты"), to: "/limits", icon: BatteryMediumIcon, active: under("/limits"), group: "work" },
  // `/notifications/all` — лента уведомлений, а не настройка
  { id: "notifications", label: t("Уведомления"), to: "/notifications", icon: BellIcon, active: (p) => p === "/notifications", group: "work" },
  { id: "people", label: t("Люди"), to: "/people", icon: UserRoundCogIcon, active: under("/people"), owner: true, group: "more" },
  { id: "mcp", label: t("Внешние ИИ"), to: "/mcp-keys", icon: KeyRoundIcon, active: under("/mcp-keys"), group: "more" },
  { id: "backup", label: t("Резервная копия"), to: "/backup", icon: DatabaseBackupIcon, active: under("/backup"), group: "more" },
  { id: "audit", label: t("Журнал"), to: "/audit", icon: ScrollTextIcon, active: under("/audit"), group: "more" },
];

/** Вкладки, видимые сейчас: вкладки владельца (`owner`) — только ему. */
export function visibleSettingsTabs(owner: boolean): SettingsTab[] {
  return SETTINGS_TABS.filter((tab) => owner || !tab.owner);
}

/** Открыта ли сейчас какая-нибудь вкладка «Настроек» (или сам `/settings`). */
export function settingsActive(pathname: string): boolean {
  return under(SETTINGS_URL)(pathname) || SETTINGS_TABS.some((tab) => tab.active(pathname));
}

/** Адрес вкладки по ключу из `/settings/<id>`; неизвестный ключ — `null`. */
export function settingsTabUrl(id: string | undefined): string | null {
  if (id === "agents") return "/agents";
  if (id === "engines") return "/models";
  if (id === "ratings") return "/ratings";
  if (id === undefined) return (SETTINGS_TABS[0] as SettingsTab).to;
  return SETTINGS_TABS.find((tab) => tab.id === id)?.to ?? null;
}
