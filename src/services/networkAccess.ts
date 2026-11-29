import { useSyncExternalStore } from 'react';
import { DEFAULT_NETWORK, NetworkSettings } from '../types';
import { getState, patchState } from './library';

let currentSettings: NetworkSettings = { ...DEFAULT_NETWORK };
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {}
  }
}

/** Получить текущие настройки сети синхронно */
export function getNetworkSettings(): NetworkSettings {
  return currentSettings;
}

/** Разрешён ли общий доступ к интернету (скачивание, обложки, аватары, обновления) */
export function isInternetAccessEnabled(): boolean {
  return currentSettings.internetAccessEnabled !== false;
}

/** Разрешён ли поиск текстов песен онлайн (при общем доступе ИЛИ при включённом тумблере «только текст») */
export function isLyricsOnlineAllowed(): boolean {
  return currentSettings.internetAccessEnabled !== false || Boolean(currentSettings.lyricsOnlyInternet);
}

/** Обновить настройки сети с сохранением на диск и оповещением подписчиков */
export function updateNetworkSettings(patch: Partial<NetworkSettings>): NetworkSettings {
  currentSettings = {
    ...currentSettings,
    ...patch,
  };

  // Сохраняем в state.json
  patchState({ network: currentSettings });
  notify();
  return currentSettings;
}

/** Синхронизировать настройки при загрузке приложения из state.json */
export function syncNetworkSettingsFromState(saved?: NetworkSettings): void {
  const fromDisk = saved || getState().network;
  currentSettings = {
    internetAccessEnabled: fromDisk?.internetAccessEnabled ?? DEFAULT_NETWORK.internetAccessEnabled,
    lyricsOnlyInternet: fromDisk?.lyricsOnlyInternet ?? DEFAULT_NETWORK.lyricsOnlyInternet,
  };
  notify();
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function getSnapshot(): NetworkSettings {
  return currentSettings;
}

/** React-хук для реактивного отслеживания настроек сети */
export function useNetworkSettings(): NetworkSettings {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
