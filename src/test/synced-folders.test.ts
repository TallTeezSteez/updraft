import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncedFolderService } from '../main/platform/win/synced-folders';

const env = {
  OneDrive: 'C:\\Users\\me\\OneDrive - Blue Ridge Electric',
  OneDriveCommercial: 'C:\\Users\\me\\OneDrive - Blue Ridge Electric',
};

test('folders inside OneDrive (including a redirected Documents) are flagged', () => {
  assert.equal(syncedFolderService('C:\\Users\\me\\OneDrive - Blue Ridge Electric\\Documents\\Wisper Clone Meetings', env), 'OneDrive (Blue Ridge Electric)');
  assert.equal(syncedFolderService('c:\\users\\ME\\onedrive - blue ridge electric', env), 'OneDrive (Blue Ridge Electric)');
  assert.equal(syncedFolderService('D:\\Backup\\OneDrive\\Meetings', {}), 'OneDrive');
});

test('other cloud folders are flagged by name', () => {
  assert.equal(syncedFolderService('C:\\Users\\me\\Dropbox\\Meetings', {}), 'Dropbox');
  assert.equal(syncedFolderService('G:\\My Drive\\Meetings', {}), 'Google Drive');
  assert.equal(syncedFolderService('C:\\Users\\me\\iCloudDrive\\Meetings', {}), 'iCloud Drive');
});

test('local folders are not flagged', () => {
  assert.equal(syncedFolderService('C:\\Users\\me\\Wisper Clone Meetings', env), null);
  assert.equal(syncedFolderService('C:\\Wisper Meetings', env), null);
  // A sibling whose name only starts the same isn't inside OneDrive.
  assert.equal(syncedFolderService('C:\\Users\\me\\OneDriveBackups\\x', { OneDrive: env.OneDrive }), null);
});
