// The Mac's side of Clipboard history. Reading and writing work as on Windows through Electron, and the helper reports
// copies. macOS has no "something was copied" signal, so the helper checks a change counter twice a second.
import type { ClipChange } from './platform';
import { WindowsClipboard } from './windows';

export class MacClipboard extends WindowsClipboard {
  override readonly name: string = 'Mac clipboard';

  override watch(onChange: (change: ClipChange) => void): void {
    super.watch(onChange);
    const helper = this.helperProcess;
    helper.watchClipboard();
    // A restarted helper starts fresh and has to be asked again.
    helper.on('ready', () => helper.watchClipboard());
  }
}
