import type { BaseDir, FileItem, FileSystem } from '@/types/system';

const prefix = '/Readest folders/';
type Directory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
type Folder = { id: string; handle: Directory };

// Chromium stores the actual user-selected OS directory handle, so re-selecting
// a folder or restarting the supervised profile keeps existing in-place books.
let db: Promise<IDBDatabase> | undefined;
function directoryStore() {
  db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ReadestDirectoryGrants', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('folders', { keyPath: 'id' });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  return db;
}
function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function chooseReadestFolder() {
  const picker = window as Window & {
    showDirectoryPicker?(input: { mode: 'read' }): Promise<Directory>;
  };
  if (!picker.showDirectoryPicker)
    throw new Error('Directory selection is unavailable in this window.');
  let handle: Directory;
  try {
    handle = await picker.showDirectoryPicker({ mode: 'read' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return '';
    throw error;
  }
  const db = await directoryStore();
  const records = await result<Folder[]>(db.transaction('folders').objectStore('folders').getAll());
  let id = '';
  for (const folder of records) {
    if (await folder.handle.isSameEntry(handle)) {
      id = folder.id;
      break;
    }
  }
  id ||= crypto.randomUUID();
  await result(db.transaction('folders', 'readwrite').objectStore('folders').put({ id, handle }));
  return prefix + id + '/' + handle.name;
}

async function lookup(path: string) {
  const [id, name, ...parts] = path.slice(prefix.length).split('/').filter(Boolean);
  if (!id || !name || parts.some((p) => p === '.' || p === '..'))
    throw new Error('Invalid library folder.');
  const db = await directoryStore();
  const stored = await result<Folder | undefined>(
    db.transaction('folders').objectStore('folders').get(id),
  );
  if (!stored || stored.handle.name !== name) throw new Error('Select the library folder again.');
  let dir = stored.handle;
  const leaf = parts.pop();
  for (const part of parts) dir = (await dir.getDirectoryHandle(part)) as Directory;
  return { dir, leaf };
}
async function open(path: string) {
  const { dir, leaf } = await lookup(path);
  if (!leaf) throw new Error('A book file is required.');
  return (await dir.getFileHandle(leaf)).getFile();
}

async function scan(dir: Directory, extensions?: string[], base = ''): Promise<FileItem[]> {
  const files: FileItem[] = [];
  for await (const handle of dir.values()) {
    if (handle.name.startsWith('.')) continue;
    const path = base + handle.name;
    if (handle.kind === 'directory')
      files.push(...(await scan(handle as Directory, extensions, path + '/')));
    else if (
      !extensions?.length ||
      extensions.includes(handle.name.split('.').pop()?.toLowerCase() || '')
    ) {
      files.push({ path, size: (await (handle as FileSystemFileHandle).getFile()).size });
    }
  }
  return files;
}

export function withDesktopFolders(storage: FileSystem): FileSystem {
  const external = (path: string, base: BaseDir) => base === 'None' && path.startsWith(prefix);
  function writable(path: string, base: BaseDir) {
    if (external(path, base))
      throw new DOMException('This library folder is open for reading.', 'NotAllowedError');
  }
  return {
    ...storage,
    async writeFile(path, base, value) {
      writable(path, base);
      return storage.writeFile(path, base, value);
    },
    async removeFile(path, base) {
      writable(path, base);
      return storage.removeFile(path, base);
    },
    async createDir(path, base, recursive) {
      writable(path, base);
      return storage.createDir(path, base, recursive);
    },
    async removeDir(path, base, recursive) {
      writable(path, base);
      return storage.removeDir(path, base, recursive);
    },
    async readDir(path, base, extensions) {
      if (!external(path, base)) return storage.readDir(path, base, extensions);
      const { dir, leaf } = await lookup(path);
      return scan(leaf ? ((await dir.getDirectoryHandle(leaf)) as Directory) : dir, extensions);
    },
    async openFile(path, base, name, fetcher) {
      return external(path, base) ? open(path) : storage.openFile(path, base, name, fetcher);
    },
    async readFile(path, base, mode) {
      if (!external(path, base)) return storage.readFile(path, base, mode);
      const file = await open(path);
      return mode === 'text' ? file.text() : file.arrayBuffer();
    },
    async copyFile(path, base, destination, target) {
      writable(destination, target);
      if (!external(path, base)) return storage.copyFile(path, base, destination, target);
      await storage.writeFile(destination, target, await open(path));
    },
    async getBlobURL(path, base) {
      return external(path, base)
        ? URL.createObjectURL(await open(path))
        : storage.getBlobURL(path, base);
    },
    async stats(path, base) {
      if (!external(path, base)) return storage.stats(path, base);
      const { dir, leaf } = await lookup(path);
      try {
        if (leaf) await dir.getDirectoryHandle(leaf);
        return {
          isFile: false,
          isDirectory: true,
          size: 0,
          mtime: null,
          atime: null,
          birthtime: null,
        };
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'TypeMismatchError')) throw error;
        const file = await (await dir.getFileHandle(leaf!)).getFile();
        return {
          isFile: true,
          isDirectory: false,
          size: file.size,
          mtime: new Date(file.lastModified),
          atime: null,
          birthtime: null,
        };
      }
    },
    async exists(path, base) {
      if (!external(path, base)) return storage.exists(path, base);
      try {
        await this.stats(path, base);
        return true;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return false;
        throw error;
      }
    },
  };
}
