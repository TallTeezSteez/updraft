import { app, Menu, type MenuItemConstructorOptions } from 'electron';
import { APP_NAME } from '../../../shared/app-identity';

/**
 * A Mac app's menu bar. Cmd+C, Cmd+V and friends in text boxes come from the Edit menu, so it has to be there. There's
 * no Reload item on purpose: Cmd+R would lose the page's state, as Ctrl+R would on Windows.
 */
export function setMacMenu(handlers: { openSettings(): void }): void {
  app.setAboutPanelOptions({ applicationName: APP_NAME, applicationVersion: app.getVersion() });
  const template: MenuItemConstructorOptions[] = [
    {
      label: APP_NAME,
      submenu: [
        { label: `About ${APP_NAME}`, role: 'about' },
        { type: 'separator' },
        { label: 'Settings...', accelerator: 'Cmd+,', click: handlers.openSettings },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { label: `Hide ${APP_NAME}`, role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: `Quit ${APP_NAME}`, role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
