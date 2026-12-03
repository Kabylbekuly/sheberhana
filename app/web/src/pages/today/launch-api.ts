import { LaunchSchema, LaunchSettingsSchema, LaunchStateSchema } from "@sheberhana/shared";
import type { Launch, LaunchSettings, LaunchState, StartLaunch } from "@sheberhana/shared";
import { request } from "../../api.ts";

/** Ключи запросов запуска дня; не начинаются с ключей `qk`, поэтому страница сбрасывает их сама по событиям. */
export const launchKey = () => ["launch"] as const;
export const launchSettingsKey = () => ["launch", "settings"] as const;

export const getLaunch = (): Promise<LaunchState> => request(LaunchStateSchema, "GET", "/api/launch");

export const startLaunch = (body: StartLaunch): Promise<Launch> => request(LaunchSchema, "POST", "/api/launch", body);

export const stopLaunch = (): Promise<Launch> => request(LaunchSchema, "POST", "/api/launch/stop");

export const getLaunchSettings = (): Promise<LaunchSettings> => request(LaunchSettingsSchema, "GET", "/api/launch/settings");

export const updateLaunchSettings = (body: LaunchSettings): Promise<LaunchSettings> =>
  request(LaunchSettingsSchema, "PUT", "/api/launch/settings", body);
