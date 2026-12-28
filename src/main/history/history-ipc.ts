import { ipcMain } from 'electron';
import { HistoryChannel } from '../../shared/history';
import type { HistoryService } from './history-service';

/** Binds the history channels to HistoryService. No logic here. */
export class HistoryIpc {
  constructor(service: HistoryService) {
    ipcMain.handle(HistoryChannel.List, () => service.view());
    ipcMain.handle(HistoryChannel.Copy, (_e, id: string) => service.copy(String(id)));
    ipcMain.handle(HistoryChannel.PasteAgain, (_e, id: string) => service.pasteAgain(String(id)));
    ipcMain.handle(HistoryChannel.Retry, (_e, id: string) => service.retry(String(id)));
    ipcMain.handle(HistoryChannel.Remove, (_e, id: string) => service.remove(String(id)));
    ipcMain.handle(HistoryChannel.ClearAll, () => service.clearAll());
  }
}
