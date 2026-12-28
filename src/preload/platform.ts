import { contextBridge } from 'electron';

/** Tells the page which system it's on, before its scripts run. */
export function exposePlatform(): void {
  contextBridge.exposeInMainWorld('updraftPlatform', process.platform);
}
