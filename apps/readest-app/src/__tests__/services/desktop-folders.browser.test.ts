import { expect, it, vi } from 'vitest';
import { WebAppService } from '@/services/webAppService';
import { chooseReadestFolder, withDesktopFolders } from '@/services/nimi/desktop-folders';

it('opens the selected folder again, reads in-place edits, and never overwrites originals', async () => {
  const root = await navigator.storage.getDirectory();
  const name = 'readest-folder-' + crypto.randomUUID();
  const dir = await root.getDirectoryHandle(name, { create: true });
  const nested = await dir.getDirectoryHandle('诗集', { create: true });
  const file = await nested.getFileHandle('唐诗.txt', { create: true });
  async function write(text: string) {
    const stream = await file.createWritable();
    await stream.write(text);
    await stream.close();
  }
  vi.stubGlobal('showDirectoryPicker', () => Promise.resolve(dir));
  try {
    await write('初稿');
    const chosen = await chooseReadestFolder();
    expect(await chooseReadestFolder()).toBe(chosen);
    const filesystem = withDesktopFolders(new WebAppService().fs);
    expect(await filesystem.readDir(chosen, 'None', ['txt'])).toEqual([
      { path: '诗集/唐诗.txt', size: 6 },
    ]);
    const path = chosen + '/诗集/唐诗.txt';
    expect(await (await filesystem.openFile(path, 'None')).text()).toBe('初稿');
    await write('再读');
    expect(await filesystem.readFile(path, 'None', 'text')).toBe('再读');
    await expect(filesystem.removeFile(path, 'None')).rejects.toThrow('open for reading');
    expect(await (await file.getFile()).text()).toBe('再读');
  } finally {
    vi.unstubAllGlobals();
    await root.removeEntry(name, { recursive: true });
  }
});
