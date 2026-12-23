import {
  FileSystem,
  BaseDir,
  AppPlatform,
  ResolvedPath,
  FileItem,
  DeleteAction,
  SaveLibraryBooksOptions,
} from '@/types/system';
import {
  Book,
  BookConfig,
  BookContent,
  FIXED_LAYOUT_FORMATS,
  ImportBookOptions,
} from '@/types/book';
import { SystemSettings } from '@/types/settings';
import { DatabaseOpts, DatabaseService } from '@/types/database';
import { SchemaType } from '@/services/database/migrate';
import type { BookNav } from '@/services/nav';
import { getOSPlatform, isValidURL } from '@/utils/misc';
import { isSafariBrowser } from '@/utils/ua';
import { getPathFilename, getURLFilename } from '@/utils/path';
import { getLibraryFilename } from '@/utils/book';
import { RemoteFile } from '@/utils/file';
import { deserializeConfig } from '@/utils/serializer';
import { detectViewTransitionGroup, detectViewTransitionsAPI } from '@/utils/viewTransition';
import { isPWA } from './environment';
import { BaseAppService } from './appService';
import * as BookSvc from './bookService';
import * as CloudSvc from './cloudService';
import * as LibrarySvc from './libraryService';
import { BookFileNotFoundError } from './errors';
import { safeLoadJSON, safeSaveJSON } from './persistence';
import {
  DATA_SUBDIR,
  DEFAULT_BOOK_SEARCH_CONFIG,
  DEFAULT_FIXED_LAYOUT_VIEW_SETTINGS,
  LOCAL_BOOKS_SUBDIR,
  LOCAL_DICTIONARIES_SUBDIR,
  LOCAL_FONTS_SUBDIR,
  LOCAL_IMAGES_SUBDIR,
  NIMI_PRIVATE_SUBDIR,
} from './constants';

const basePrefix = async () => '';
const COVER_CONCURRENCY = 20;

let activeWebAccountId: string | null = null;
let activeWebAccountEpoch = 0;
const activeWebPrivateBookHashes = new Set<string>();

export class PrivateStorageSessionAbortError extends Error {
  constructor(message = 'Nimi session changed before the private storage operation completed.') {
    super(message);
    this.name = 'PrivateStorageSessionAbortError';
  }
}

export function getWebPrivateAccountDir(accountId: string): string {
  return `${NIMI_PRIVATE_SUBDIR}/${encodeURIComponent(accountId)}`;
}

export function getWebPrivateBooksSubdir(accountId: string): string {
  return `${getWebPrivateAccountDir(accountId)}/Books`;
}

export function getActiveWebAccountId(): string | null {
  return activeWebAccountId;
}

export function getActiveWebAccountEpoch(): number {
  return activeWebAccountEpoch;
}

export function setActiveWebAccountId(accountId: string | null): void {
  const normalized = accountId && accountId.trim() ? accountId : null;
  if (normalized !== activeWebAccountId) {
    activeWebAccountId = normalized;
    activeWebAccountEpoch++;
    activeWebPrivateBookHashes.clear();
  }
}

export function isActiveWebPrivateBookHash(hash: string): boolean {
  return activeWebAccountId !== null && activeWebPrivateBookHashes.has(hash);
}

const parsePrivateAccountFromFp = (fp: string): string | null => {
  const prefix = `${NIMI_PRIVATE_SUBDIR}/`;
  if (!fp.startsWith(prefix)) return null;
  const rest = fp.slice(prefix.length);
  const slash = rest.indexOf('/');
  const encoded = slash === -1 ? rest : rest.slice(0, slash);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
};

const assertPrivateAccountActive = (accountId: string, expectedEpoch?: number): void => {
  if (
    !accountId ||
    activeWebAccountId !== accountId ||
    (expectedEpoch !== undefined && activeWebAccountEpoch !== expectedEpoch)
  ) {
    throw new PrivateStorageSessionAbortError(
      'Nimi session changed before the private book could be saved.',
    );
  }
};

export function registerActiveWebPrivateBookHash(
  accountId: string,
  hash: string,
  expectedEpoch?: number,
): void {
  assertPrivateAccountActive(accountId, expectedEpoch);
  activeWebPrivateBookHashes.add(hash);
}

export function unregisterActiveWebPrivateBookHash(hash: string): void {
  activeWebPrivateBookHashes.delete(hash);
}

interface PrivateFileSystemScope {
  accountId: string;
  epoch: number;
}

function createPrivateScopedFileSystem(
  baseFs: FileSystem,
  getScope: () => PrivateFileSystemScope | null,
): FileSystem {
  const rewrite = (path: string, base: BaseDir): { path: string; base: BaseDir } => {
    const scope = getScope();
    if (!scope) return { path, base };
    assertPrivateAccountActive(scope.accountId, scope.epoch);
    const privatePrefix = getWebPrivateBooksSubdir(scope.accountId);
    if (base === 'Books') {
      const normalized = path.replace(/^[/\\]+/, '');
      return { path: normalized ? `${privatePrefix}/${normalized}` : privatePrefix, base: 'None' };
    }
    const booksPrefix = `${LOCAL_BOOKS_SUBDIR}/`;
    if (base === 'None' && path.startsWith(booksPrefix)) {
      const rel = path.slice(booksPrefix.length).replace(/^[/\\]+/, '');
      return { path: rel ? `${privatePrefix}/${rel}` : privatePrefix, base: 'None' };
    }
    if (base === 'None' && path === LOCAL_BOOKS_SUBDIR) {
      return { path: privatePrefix, base: 'None' };
    }
    return { path, base };
  };

  return {
    resolvePath(path: string, base: BaseDir) {
      const target = rewrite(path, base);
      return baseFs.resolvePath(target.path, target.base);
    },
    async getPrefix(base: BaseDir) {
      const scope = getScope();
      if (scope && base === 'Books') {
        assertPrivateAccountActive(scope.accountId, scope.epoch);
        return getWebPrivateBooksSubdir(scope.accountId);
      }
      return baseFs.getPrefix(base);
    },
    getURL(path: string) {
      return baseFs.getURL(path);
    },
    async getBlobURL(path: string, base: BaseDir) {
      const target = rewrite(path, base);
      return baseFs.getBlobURL(target.path, target.base);
    },
    async getImageURL(path: string) {
      const target = rewrite(path, 'None');
      return baseFs.getImageURL(target.path);
    },
    async openFile(path: string, base: BaseDir, filename?: string, fetcher?: typeof fetch) {
      const target = rewrite(path, base);
      return baseFs.openFile(target.path, target.base, filename, fetcher);
    },
    async copyFile(srcPath: string, srcBase: BaseDir, dstPath: string, dstBase: BaseDir) {
      const src = rewrite(srcPath, srcBase);
      const dst = rewrite(dstPath, dstBase);
      return baseFs.copyFile(src.path, src.base, dst.path, dst.base);
    },
    async readFile(path: string, base: BaseDir, mode: 'text' | 'binary') {
      const target = rewrite(path, base);
      return baseFs.readFile(target.path, target.base, mode);
    },
    async writeFile(path: string, base: BaseDir, content: string | ArrayBuffer | File) {
      const target = rewrite(path, base);
      return baseFs.writeFile(target.path, target.base, content);
    },
    async removeFile(path: string, base: BaseDir) {
      const target = rewrite(path, base);
      return baseFs.removeFile(target.path, target.base);
    },
    async readDir(path: string, base: BaseDir, extensions?: string[]) {
      const target = rewrite(path, base);
      return baseFs.readDir(target.path, target.base, extensions);
    },
    async createDir(path: string, base: BaseDir, recursive?: boolean) {
      const target = rewrite(path, base);
      return baseFs.createDir(target.path, target.base, recursive);
    },
    async removeDir(path: string, base: BaseDir, recursive?: boolean) {
      const target = rewrite(path, base);
      return baseFs.removeDir(target.path, target.base, recursive);
    },
    async exists(path: string, base: BaseDir) {
      const target = rewrite(path, base);
      return baseFs.exists(target.path, target.base);
    },
    async stats(path: string, base: BaseDir) {
      const target = rewrite(path, base);
      return baseFs.stats(target.path, target.base);
    },
  };
}

const extractFirstPathSegment = (raw: string): string | null => {
  const trimmed = raw.replace(/^[/\\]+/, '');
  if (!trimmed) return null;
  const sep = trimmed.search(/[/\\]/);
  return sep === -1 ? trimmed : trimmed.slice(0, sep);
};

const resolveBooksPath = (relativePath: string): string => {
  if (activeWebAccountId) {
    const segment = extractFirstPathSegment(relativePath);
    if (segment && activeWebPrivateBookHashes.has(segment)) {
      const normalized = relativePath.replace(/^[/\\]+/, '');
      return `${getWebPrivateBooksSubdir(activeWebAccountId)}/${normalized}`;
    }
  }
  return `${LOCAL_BOOKS_SUBDIR}/${relativePath}`;
};

const resolvePath = (path: string, base: BaseDir, bypassPrivateRouting = false): ResolvedPath => {
  switch (base) {
    case 'Data':
      return { baseDir: 0, basePrefix, fp: `${DATA_SUBDIR}/${path}`, base };
    case 'Books':
      return {
        baseDir: 0,
        basePrefix,
        fp: bypassPrivateRouting ? `${LOCAL_BOOKS_SUBDIR}/${path}` : resolveBooksPath(path),
        base,
      };
    case 'Fonts':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_FONTS_SUBDIR}/${path}`, base };
    case 'Images':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_IMAGES_SUBDIR}/${path}`, base };
    case 'Dictionaries':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_DICTIONARIES_SUBDIR}/${path}`, base };
    case 'None': {
      const booksPrefix = `${LOCAL_BOOKS_SUBDIR}/`;
      if (!bypassPrivateRouting && path.startsWith(booksPrefix)) {
        return {
          baseDir: 0,
          basePrefix,
          fp: resolveBooksPath(path.slice(booksPrefix.length)),
          base,
        };
      }
      return { baseDir: 0, basePrefix, fp: path, base };
    }
    default:
      return { baseDir: 0, basePrefix, fp: `${base}/${path}`, base };
  }
};

const dbName = 'AppFileSystem';
const dbVersion = 1;

async function openIndexedDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'path' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const parsePrivateBookHashFromPath = (path: string): string | null => {
  const prefix = `${NIMI_PRIVATE_SUBDIR}/`;
  if (!path.startsWith(prefix)) return null;
  const parts = path.slice(prefix.length).split('/');
  if (parts.length < 3 || parts[1] !== 'Books') return null;
  const segment = parts[2];
  if (
    !segment ||
    segment === 'library.json' ||
    segment === 'library.json.bak' ||
    segment === 'library_backup.json'
  ) {
    return null;
  }
  return segment;
};

const OPFS_PRIVATE_PREFIX = `${NIMI_PRIVATE_SUBDIR.replace(/[/\\]+/g, '_')}_`;

const encodeOpfsAccountSegment = (accountId: string): string =>
  encodeURIComponent(accountId).replace(/_/g, '%5F');

const toOpfsDatabaseName = (fullPath: string): string => {
  const privatePrefix = `${NIMI_PRIVATE_SUBDIR}/`;
  if (fullPath.startsWith(privatePrefix)) {
    const rest = fullPath.slice(privatePrefix.length);
    const slash = rest.indexOf('/');
    if (slash !== -1) {
      const rawSegment = rest.slice(0, slash);
      const remainder = rest.slice(slash + 1);
      let accountId: string;
      try {
        accountId = decodeURIComponent(rawSegment);
      } catch {
        accountId = rawSegment;
      }
      const flatRemainder = remainder.replace(/[/\\]+/g, '_').replace(/^_+/, '');
      return `${OPFS_PRIVATE_PREFIX}${encodeOpfsAccountSegment(accountId)}_${flatRemainder}`;
    }
  }
  return fullPath.replace(/[/\\]+/g, '_').replace(/^_+/, '');
};

async function clearWebPrivateOpfsFiles(options: {
  onlyAccountId: string | null;
  keepAccountId: string | null;
}): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    const iterable = root as unknown as {
      entries?: () => AsyncIterableIterator<[string, { kind: string }]>;
    };
    if (typeof iterable.entries !== 'function') return;
    const onlyPrefix = options.onlyAccountId
      ? `${OPFS_PRIVATE_PREFIX}${encodeOpfsAccountSegment(options.onlyAccountId)}_`
      : null;
    const keepPrefix =
      !onlyPrefix && options.keepAccountId
        ? `${OPFS_PRIVATE_PREFIX}${encodeOpfsAccountSegment(options.keepAccountId)}_`
        : null;
    const toRemove: string[] = [];
    for await (const [name] of iterable.entries()) {
      if (!name.startsWith(OPFS_PRIVATE_PREFIX)) continue;
      if (onlyPrefix) {
        if (name.startsWith(onlyPrefix)) toRemove.push(name);
      } else if (!keepPrefix || !name.startsWith(keepPrefix)) {
        toRemove.push(name);
      }
    }
    for (const name of toRemove) {
      await root.removeEntry(name, { recursive: true }).catch(() => {});
    }
  } catch {
    // Best-effort OPFS cleanup when storage directory is unavailable or restricted.
  }
}

/**
 * Clears ONLY account-owned private books stored under `Readest/NimiPrivate`
 * (and their per-book TTS caches). When `onlyAccountId` is provided, only that
 * account's isolated directory is removed; other accounts and guest/device
 * books, highlights, notes, and reading progress under `Readest/Books` are
 * never wiped.
 */
export async function clearWebPrivateLibraryFiles(options?: {
  onlyAccountId?: string;
  keepAccountId?: string;
}): Promise<string[]> {
  if (typeof indexedDB === 'undefined') return [];
  const onlyAccountId = options?.onlyAccountId?.trim() || null;
  const keepAccountId = onlyAccountId ? null : options?.keepAccountId?.trim() || null;
  const onlyAccountDir = onlyAccountId ? getWebPrivateAccountDir(onlyAccountId) : null;
  const onlyPrefix = onlyAccountDir ? `${onlyAccountDir}/` : null;
  const keepAccountDir = keepAccountId ? getWebPrivateAccountDir(keepAccountId) : null;
  const keepPrefix = keepAccountDir ? `${keepAccountDir}/` : null;
  const removedHashes = new Set<string>();
  const db = await openIndexedDB();
  return new Promise<string[]>((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    const store = transaction.objectStore('files');
    const scanPrefix = onlyPrefix ?? `${NIMI_PRIVATE_SUBDIR}/`;
    if (onlyAccountDir) {
      store.delete(onlyAccountDir);
    } else if (!keepPrefix) {
      store.delete(NIMI_PRIVATE_SUBDIR);
    }

    const purgeTtsCacheForHash = (hash: string) => {
      if (removedHashes.has(hash)) return;
      removedHashes.add(hash);
      const ttsDir = `Cache/tts-cache/${hash}`;
      const ttsPrefix = `${ttsDir}/`;
      store.delete(ttsDir);
      const ttsRequest = store.openCursor(
        IDBKeyRange.bound(ttsPrefix, `${ttsPrefix}\uffff`, false, true),
      );
      ttsRequest.onsuccess = () => {
        const cursor = ttsRequest.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    };

    const stripLeakedAccountRows = (libraryPath: string) => {
      const getReq = store.get(libraryPath);
      getReq.onsuccess = () => {
        const entry = getReq.result as { path: string; content: unknown } | undefined;
        if (!entry || typeof entry.content !== 'string') return;
        try {
          const parsed = JSON.parse(entry.content) as unknown;
          if (!Array.isArray(parsed)) return;
          let changed = false;
          const kept: unknown[] = [];
          for (const item of parsed) {
            if (
              item &&
              typeof item === 'object' &&
              'nimiAccountId' in item &&
              typeof (item as { nimiAccountId?: unknown }).nimiAccountId === 'string'
            ) {
              const itemAccountId = (item as { nimiAccountId: string }).nimiAccountId;
              const shouldStrip = onlyAccountId
                ? itemAccountId === onlyAccountId
                : itemAccountId !== keepAccountId;
              if (shouldStrip) {
                changed = true;
                const hash = (item as { hash?: unknown }).hash;
                if (typeof hash === 'string' && hash) purgeTtsCacheForHash(hash);
                continue;
              }
            }
            kept.push(item);
          }
          if (changed) {
            store.put({ path: libraryPath, content: JSON.stringify(kept) });
          }
        } catch {
          // Leave unreadable files untouched so device data is never corrupted.
        }
      };
    };

    const request = store.openCursor(
      IDBKeyRange.bound(scanPrefix, `${scanPrefix}\uffff`, false, true),
    );
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        const key = String(cursor.key);
        const shouldKeep =
          Boolean(keepPrefix) && (key === keepAccountDir || key.startsWith(keepPrefix!));
        if (!shouldKeep) {
          const hash = parsePrivateBookHashFromPath(key);
          if (hash) purgeTtsCacheForHash(hash);
          cursor.delete();
        }
        cursor.continue();
      }
    };

    const libraryFilename = getLibraryFilename();
    stripLeakedAccountRows(`${LOCAL_BOOKS_SUBDIR}/${libraryFilename}`);
    stripLeakedAccountRows(`${LOCAL_BOOKS_SUBDIR}/${libraryFilename}.bak`);

    transaction.oncomplete = () => {
      db.close();
      if (
        (onlyAccountId && activeWebAccountId === onlyAccountId) ||
        (!onlyAccountId && (!keepAccountId || activeWebAccountId !== keepAccountId))
      ) {
        activeWebPrivateBookHashes.clear();
      }
      void clearWebPrivateOpfsFiles({ onlyAccountId, keepAccountId }).then(
        () => resolve(Array.from(removedHashes)),
        () => resolve(Array.from(removedHashes)),
      );
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

/**
 * Flushes pending throttled `library.json` progress updates for an account
 * that is cleanly detaching (sign-out, account switch, unavailability, or
 * revocation) so its isolated `Readest/NimiPrivate/<accountId>/Books/library.json`
 * reflects its latest reading progress even after `activeWebAccountId` is cleared.
 */
export async function flushDetachedWebPrivateLibraryBooks(
  accountId: string,
  books: Book[],
): Promise<void> {
  if (typeof indexedDB === 'undefined' || !accountId.trim() || books.length === 0) return;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const incoming = books
    .filter((book) => book.nimiAccountId === accountId)
    .map(({ coverImageUrl, ...rest }) => ({
      ...rest,
      nimiAccountId: accountId,
    }));
  if (incoming.length === 0) return;

  const libraryPath = `${getWebPrivateBooksSubdir(accountId)}/${getLibraryFilename()}`;
  const backupPath = `${libraryPath}.bak`;
  const db = await openIndexedDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    const store = transaction.objectStore('files');
    const getReq = store.get(libraryPath);
    getReq.onsuccess = () => {
      const entry = getReq.result as { path: string; content: unknown } | undefined;
      let existing: Book[] = [];
      let rawExisting: string | null = null;
      if (entry && typeof entry.content === 'string') {
        rawExisting = entry.content;
        try {
          const parsed = JSON.parse(entry.content) as unknown;
          if (Array.isArray(parsed)) existing = parsed as Book[];
        } catch {
          existing = [];
        }
      }
      const merged = new Map<string, Book>();
      for (const book of existing) merged.set(book.hash, book);
      for (const book of incoming) merged.set(book.hash, book);
      const serialized = JSON.stringify(Array.from(merged.values()));
      store.put({ path: backupPath, content: rawExisting ?? serialized });
      store.put({ path: libraryPath, content: serialized });
    };
    getReq.onerror = () => reject(getReq.error);
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

const indexedDBFileSystem: FileSystem = {
  resolvePath,
  async getPrefix(base: BaseDir) {
    const { basePrefix, fp } = this.resolvePath('', base);
    const basePath = await basePrefix();
    const prefix = fp ? (basePath ? `${basePath}/${fp}` : fp) : basePath;
    return prefix.replace(/\/+$/, '');
  },
  getURL(path: string) {
    if (isValidURL(path)) {
      return path;
    } else {
      return URL.createObjectURL(new Blob([path]));
    }
  },
  async getBlobURL(path: string, base: BaseDir) {
    if (isValidURL(path)) {
      return path;
    }
    try {
      const content = await this.readFile(path, base, 'binary');
      return URL.createObjectURL(new Blob([content]));
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) {
        throw error;
      }
      return '';
    }
  },
  async getImageURL(path: string) {
    return await this.getBlobURL(path, 'None');
  },
  async openFile(path: string, base: BaseDir, filename?: string, fetcher?: typeof fetch) {
    if (isValidURL(path)) {
      return await new RemoteFile(
        path,
        filename || getURLFilename(path),
        '',
        Date.now(),
        fetcher,
      ).open();
    } else {
      const content = await this.readFile(path, base, 'binary');
      return new File([content], filename || getPathFilename(path));
    }
  },
  async copyFile(srcPath: string, srcBase: BaseDir, dstPath: string, dstBase: BaseDir) {
    const { fp: srcFp } = this.resolvePath(srcPath, srcBase);
    const { fp: dstFp } = this.resolvePath(dstPath, dstBase);
    const srcPrivateAccount = parsePrivateAccountFromFp(srcFp);
    const dstPrivateAccount = parsePrivateAccountFromFp(dstFp);
    const startEpoch = activeWebAccountEpoch;
    if (srcPrivateAccount) assertPrivateAccountActive(srcPrivateAccount, startEpoch);
    if (dstPrivateAccount) assertPrivateAccountActive(dstPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (srcPrivateAccount) assertPrivateAccountActive(srcPrivateAccount, startEpoch);
      if (dstPrivateAccount) assertPrivateAccountActive(dstPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');
      const getRequest = store.get(srcFp);
      let failed = false;

      getRequest.onsuccess = () => {
        const data = getRequest.result;
        if (!data) {
          failed = true;
          reject(new Error(`File not found: ${srcFp}`));
          return;
        }
        try {
          if (srcPrivateAccount) assertPrivateAccountActive(srcPrivateAccount, startEpoch);
          if (dstPrivateAccount) assertPrivateAccountActive(dstPrivateAccount, startEpoch);
        } catch (error) {
          failed = true;
          reject(error);
          return;
        }
        store.put({ path: dstFp, content: data.content });
      };

      getRequest.onerror = () => {
        failed = true;
        reject(getRequest.error);
      };
      transaction.oncomplete = () => {
        db.close();
        if (!failed) resolve();
      };
      transaction.onerror = () => {
        db.close();
        if (!failed) reject(transaction.error);
      };
    });
  },
  async readFile(path: string, base: BaseDir, mode: 'text' | 'binary') {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<string | ArrayBuffer>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.get(fp);

      request.onsuccess = async () => {
        try {
          if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
        } catch (error) {
          reject(error);
          return;
        }
        if (request.result) {
          const content = request.result.content;
          if (mode === 'text') {
            if (content instanceof Blob) {
              resolve(await content.text());
            } else if (content instanceof ArrayBuffer) {
              resolve(new TextDecoder().decode(content));
            } else {
              resolve(content);
            }
          } else {
            if (content instanceof Blob) {
              const arrayBuffer = await content.arrayBuffer();
              resolve(arrayBuffer);
            } else if (content instanceof ArrayBuffer) {
              resolve(content);
            } else if (typeof content === 'string') {
              resolve(new TextEncoder().encode(content).buffer as ArrayBuffer);
            } else {
              reject(new Error('Unsupported content type in IndexedDB'));
            }
          }
        } else {
          reject(new Error(`File not found: ${fp}`));
        }
      };

      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  },
  async writeFile(path: string, base: BaseDir, content: string | ArrayBuffer | File) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);

    if (content instanceof File) {
      content = await content.arrayBuffer();
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    }
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');

      try {
        if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
      } catch (error) {
        db.close();
        reject(error);
        return;
      }
      store.put({ path: fp, content });

      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
    });
  },
  async removeFile(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');

      store.delete(fp);

      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
    });
  },
  async createDir(path: string, base: BaseDir) {
    return await this.writeFile(path, base, '');
  },
  async removeDir(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');
      const request = store.getAll();
      let failed = false;

      request.onsuccess = () => {
        try {
          if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
        } catch (error) {
          failed = true;
          reject(error);
          return;
        }
        const cleanFp = fp.replace(/\/+$/, '');
        const files = request.result as { path: string }[];
        files.forEach((file) => {
          if (file.path === cleanFp || file.path.startsWith(`${cleanFp}/`)) {
            store.delete(file.path);
          }
        });
      };

      request.onerror = () => {
        failed = true;
        reject(request.error);
      };
      transaction.oncomplete = () => {
        db.close();
        if (!failed) resolve();
      };
      transaction.onerror = () => {
        db.close();
        if (!failed) reject(transaction.error);
      };
    });
  },
  async readDir(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const prefix = fp.endsWith('/') ? fp : `${fp}/`;
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<FileItem[]>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      // Keys are file paths: constrain to the directory prefix instead of
      // materializing the whole store (every book blob) per listing — an
      // unbounded getAll() here cost seconds per call on large libraries.
      const request = store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, true));

      request.onsuccess = () => {
        try {
          if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
        } catch (error) {
          reject(error);
          return;
        }
        const files = request.result as { path: string; content: string | ArrayBuffer | Blob }[];
        resolve(
          files
            .filter((file) => file.path.startsWith(prefix))
            .map((file) => ({
              path: file.path.slice(prefix.length),
              size:
                file.content instanceof Blob
                  ? file.content.size
                  : typeof file.content === 'string'
                    ? file.content.length
                    : file.content instanceof ArrayBuffer
                      ? file.content.byteLength
                      : 0,
            })),
        );
      };

      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  },
  async exists(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.getKey(fp);

      request.onsuccess = () => resolve(request.result !== undefined);
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  },
  async stats(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const targetPrivateAccount = parsePrivateAccountFromFp(fp);
    const startEpoch = activeWebAccountEpoch;
    if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    const db = await openIndexedDB();
    try {
      if (targetPrivateAccount) assertPrivateAccountActive(targetPrivateAccount, startEpoch);
    } catch (error) {
      db.close();
      throw error;
    }

    return new Promise((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.get(fp);

      request.onsuccess = () => {
        const result = request.result;
        if (result) {
          const content = result.content;
          const size =
            content instanceof Blob
              ? content.size
              : typeof content === 'string'
                ? content.length
                : content instanceof ArrayBuffer
                  ? content.byteLength
                  : 0;
          resolve({
            isFile: true,
            isDirectory: false,
            size,
            mtime: null,
            atime: null,
            birthtime: null,
          });
        } else {
          reject(new Error(`File not found: ${fp}`));
        }
      };

      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  },
};

export class WebAppService extends BaseAppService {
  fs = indexedDBFileSystem;
  override canReadExternalDir = process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'desktop';
  override isMobile = ['android', 'ios'].includes(getOSPlatform());
  override appPlatform = 'web' as AppPlatform;
  override supportsCanvasContext2DFilter = !isSafariBrowser();
  override supportsViewTransitionsAPI = detectViewTransitionsAPI();
  override supportsViewTransitionGroup = detectViewTransitionGroup();
  override hasSafeAreaInset = isPWA();

  override async init() {
    if (this.canReadExternalDir) {
      const { withDesktopFolders } = await import('./nimi/desktop-folders');
      this.fs = withDesktopFolders(indexedDBFileSystem);
    }
    await this.loadSettings();
    await this.prepareBooksDir();
    await this.runMigrations();
  }

  override async runMigrations() {
    try {
      const settings = await this.loadSettings();
      const lastMigrationVersion = settings.migrationVersion || 0;

      await super.runMigrations(lastMigrationVersion, settings);

      if (lastMigrationVersion < this.CURRENT_MIGRATION_VERSION) {
        await this.saveSettings({
          ...settings,
          migrationVersion: this.CURRENT_MIGRATION_VERSION,
        });
      }
    } catch (error) {
      console.error('Failed to run migrations:', error);
    }
  }

  override resolvePath(fp: string, base: BaseDir): ResolvedPath {
    return this.fs.resolvePath(fp, base);
  }

  private isUnauthorizedPrivateBook(book: Book): boolean {
    return Boolean(book.nimiAccountId && book.nimiAccountId !== activeWebAccountId);
  }

  private createBookPrivateFs(book: Book): FileSystem | null {
    if (!book.nimiAccountId) return null;
    const scope: PrivateFileSystemScope = {
      accountId: book.nimiAccountId,
      epoch: activeWebAccountEpoch,
    };
    return createPrivateScopedFileSystem(this.fs, () => scope);
  }

  private createDeviceOnlyFs(): FileSystem {
    if (this.canReadExternalDir) {
      return this.fs;
    }
    const deviceFs = Object.create(this.fs) as FileSystem;
    deviceFs.resolvePath = (path: string, base: BaseDir) => resolvePath(path, base, true);
    return deviceFs;
  }

  override async importBook(
    file: string | File,
    books: Book[],
    options: ImportBookOptions = {},
  ): Promise<Book | null> {
    const requestedAccountId = options.nimiAccountId;
    const startEpoch = activeWebAccountEpoch;
    if (requestedAccountId) {
      assertPrivateAccountActive(requestedAccountId, startEpoch);
    }

    let activePrivateScope: PrivateFileSystemScope | null = requestedAccountId
      ? { accountId: requestedAccountId, epoch: startEpoch }
      : null;
    const importFs = requestedAccountId
      ? createPrivateScopedFileSystem(this.fs, () => activePrivateScope)
      : this.createDeviceOnlyFs();

    let newlyRegisteredPrivateHash: string | null = null;

    try {
      const imported = await BookSvc.importBook(importFs, file, books, {
        saveBookConfig: async (book, config) => {
          if (book.nimiAccountId) {
            assertPrivateAccountActive(book.nimiAccountId, startEpoch);
          }
          await BookSvc.saveBookConfig(importFs, book, config);
        },
        generateCoverImageUrl: async (book) => {
          if (book.nimiAccountId) {
            assertPrivateAccountActive(book.nimiAccountId, startEpoch);
          }
          return BookSvc.generateCoverImageUrl(
            {
              fs: importFs,
              appPlatform: this.appPlatform,
              localBooksDir: this.localBooksDir,
            },
            book,
          );
        },
        osPlatform: this.osPlatform,
        ...options,
        onPrepareBookStorage: (book) => {
          if (book.nimiAccountId) {
            const wasRegistered = isActiveWebPrivateBookHash(book.hash);
            registerActiveWebPrivateBookHash(book.nimiAccountId, book.hash, startEpoch);
            activePrivateScope = { accountId: book.nimiAccountId, epoch: startEpoch };
            if (!wasRegistered) {
              newlyRegisteredPrivateHash = book.hash;
            }
          } else {
            activePrivateScope = null;
          }
        },
        onDeviceCopyPersisted: async (deviceBook) => {
          // A private row can hide a live device row with its own reading state.
          const shelf = await safeLoadJSON<Book[]>(importFs, getLibraryFilename(), 'Books', []);
          if (
            shelf.some(
              (book) => !book.nimiAccountId && !book.deletedAt && book.hash === deviceBook.hash,
            )
          ) {
            return;
          }
          await super.saveLibraryBooks([deviceBook]);
        },
      });

      if (imported?.nimiAccountId) {
        assertPrivateAccountActive(imported.nimiAccountId, startEpoch);
      }

      return imported;
    } catch (error) {
      if (newlyRegisteredPrivateHash) {
        unregisterActiveWebPrivateBookHash(newlyRegisteredPrivateHash);
      }
      throw error;
    }
  }

  override async deleteBook(book: Book, deleteAction: DeleteAction): Promise<void> {
    if (this.isUnauthorizedPrivateBook(book)) return;
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        await CloudSvc.deleteBook(this.createDeviceOnlyFs(), book, deleteAction);
        return;
      }
      return super.deleteBook(book, deleteAction);
    }
    try {
      await CloudSvc.deleteBook(scopedFs, book, deleteAction);
      if (deleteAction !== 'cloud') {
        unregisterActiveWebPrivateBookHash(book.hash);
      }
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return;
      throw error;
    }
    if (deleteAction === 'cloud') return;
    try {
      const [downloads, cache, sessions] = await Promise.all([
        import('@/services/tts/ttsDownloadManager'),
        import('@/services/tts/providers/bookCacheStore'),
        import('@/services/tts/TTSSessionManager'),
      ]);
      await downloads.ttsDownloadManager.removeBook(book.hash);
      await sessions.ttsSessionManager.stopBook(book.hash, 'deleted');
      await cache.clearBookTTSDownloads(this, book.hash);
    } catch (err) {
      console.warn('Failed to clear downloaded TTS audio for deleted book', err);
    }
  }

  override async generateCoverImageUrl(book: Book): Promise<string> {
    if (this.isUnauthorizedPrivateBook(book)) return '';
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        return BookSvc.generateCoverImageUrl(
          {
            fs: this.createDeviceOnlyFs(),
            appPlatform: this.appPlatform,
            localBooksDir: this.localBooksDir,
          },
          book,
        );
      }
      return super.generateCoverImageUrl(book);
    }
    try {
      return await BookSvc.generateCoverImageUrl(
        { fs: scopedFs, appPlatform: this.appPlatform, localBooksDir: this.localBooksDir },
        book,
      );
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return '';
      throw error;
    }
  }

  override async updateCoverImage(
    book: Book,
    imageUrl?: string,
    imageFile?: string,
  ): Promise<void> {
    if (this.isUnauthorizedPrivateBook(book)) return;
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        await BookSvc.updateCoverImage(
          {
            fs: this.createDeviceOnlyFs(),
            appPlatform: this.appPlatform,
            localBooksDir: this.localBooksDir,
          },
          book,
          imageUrl,
          imageFile,
        );
        return;
      }
      return super.updateCoverImage(book, imageUrl, imageFile);
    }
    try {
      await BookSvc.updateCoverImage(
        { fs: scopedFs, appPlatform: this.appPlatform, localBooksDir: this.localBooksDir },
        book,
        imageUrl,
        imageFile,
      );
    } catch (error) {
      if (!(error instanceof PrivateStorageSessionAbortError)) throw error;
    }
  }

  override async isBookAvailable(book: Book): Promise<boolean> {
    if (this.isUnauthorizedPrivateBook(book)) return false;
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        return BookSvc.isBookAvailable(this.createDeviceOnlyFs(), book);
      }
      return super.isBookAvailable(book);
    }
    try {
      return await BookSvc.isBookAvailable(scopedFs, book);
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return false;
      throw error;
    }
  }

  override async loadBookContent(book: Book): Promise<BookContent> {
    if (this.isUnauthorizedPrivateBook(book)) {
      throw new BookFileNotFoundError();
    }
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        return BookSvc.loadBookContent(this.createDeviceOnlyFs(), book);
      }
      return super.loadBookContent(book);
    }
    try {
      return await BookSvc.loadBookContent(scopedFs, book);
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) {
        throw new BookFileNotFoundError();
      }
      throw error;
    }
  }

  override async loadBookConfig(book: Book, settings: SystemSettings): Promise<BookConfig> {
    const emptyConfig = () => {
      const globalViewSettings = {
        ...settings.globalViewSettings,
        ...(FIXED_LAYOUT_FORMATS.has(book.format) ? DEFAULT_FIXED_LAYOUT_VIEW_SETTINGS : {}),
      };
      return deserializeConfig('{}', globalViewSettings, DEFAULT_BOOK_SEARCH_CONFIG);
    };
    if (this.isUnauthorizedPrivateBook(book)) {
      return emptyConfig();
    }
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        return BookSvc.loadBookConfig(this.createDeviceOnlyFs(), book, settings);
      }
      return super.loadBookConfig(book, settings);
    }
    try {
      return await BookSvc.loadBookConfig(scopedFs, book, settings);
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) {
        return emptyConfig();
      }
      throw error;
    }
  }

  override async saveBookConfig(book: Book, config: BookConfig, settings?: SystemSettings) {
    if (this.isUnauthorizedPrivateBook(book)) return;
    const scopedFs = this.createBookPrivateFs(book);
    if (scopedFs) {
      try {
        await BookSvc.saveBookConfig(scopedFs, book, config, settings);
      } catch (error) {
        if (!(error instanceof PrivateStorageSessionAbortError)) throw error;
      }
      return;
    }
    if (isActiveWebPrivateBookHash(book.hash)) {
      return BookSvc.saveBookConfig(this.createDeviceOnlyFs(), book, config, settings);
    }
    return super.saveBookConfig(book, config, settings);
  }

  override async loadBookNav(book: Book): Promise<BookNav | null> {
    if (this.isUnauthorizedPrivateBook(book)) return null;
    const scopedFs = this.createBookPrivateFs(book);
    if (!scopedFs) {
      if (isActiveWebPrivateBookHash(book.hash)) {
        return BookSvc.loadBookNav(this.createDeviceOnlyFs(), book);
      }
      return super.loadBookNav(book);
    }
    try {
      return await BookSvc.loadBookNav(scopedFs, book);
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return null;
      throw error;
    }
  }

  override async saveBookNav(book: Book, nav: BookNav): Promise<void> {
    if (this.isUnauthorizedPrivateBook(book)) return;
    const scopedFs = this.createBookPrivateFs(book);
    if (scopedFs) {
      try {
        await BookSvc.saveBookNav(scopedFs, book, nav);
      } catch (error) {
        if (!(error instanceof PrivateStorageSessionAbortError)) throw error;
      }
      return;
    }
    if (isActiveWebPrivateBookHash(book.hash)) {
      return BookSvc.saveBookNav(this.createDeviceOnlyFs(), book, nav);
    }
    return super.saveBookNav(book, nav);
  }

  override async loadLibraryBooks(): Promise<Book[]> {
    const deviceFs = this.createDeviceOnlyFs();
    const rawDeviceBooks = await LibrarySvc.loadLibraryBooks(deviceFs, (book) =>
      BookSvc.generateCoverImageUrl(
        { fs: deviceFs, appPlatform: this.appPlatform, localBooksDir: this.localBooksDir },
        book,
      ),
    );
    const deviceBooks = rawDeviceBooks.filter((book) => !book.nimiAccountId);

    const accountId = getActiveWebAccountId();
    const startEpoch = activeWebAccountEpoch;
    if (!accountId) {
      return deviceBooks;
    }

    const privatePrefix = getWebPrivateBooksSubdir(accountId);
    const scopedFs = createPrivateScopedFileSystem(this.fs, () => ({
      accountId,
      epoch: startEpoch,
    }));
    let rawPrivateBooks: Book[] = [];
    try {
      rawPrivateBooks = await safeLoadJSON<Book[]>(
        scopedFs,
        `${privatePrefix}/${getLibraryFilename()}`,
        'None',
        [],
      );
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return deviceBooks;
      throw error;
    }
    if (getActiveWebAccountId() !== accountId || activeWebAccountEpoch !== startEpoch) {
      return deviceBooks;
    }

    const liveDeviceHashes = new Set(
      deviceBooks.filter((book) => !book.deletedAt).map((book) => book.hash),
    );
    const privateBooks: Book[] = [];
    for (const book of rawPrivateBooks) {
      if (book.deletedAt && liveDeviceHashes.has(book.hash)) {
        // Explicit deletion of a private copy falls back cleanly to the live device copy.
        activeWebPrivateBookHashes.delete(book.hash);
        continue;
      }
      book.nimiAccountId = accountId;
      if (book.deletedAt) {
        activeWebPrivateBookHashes.delete(book.hash);
      } else {
        // Live private book takes precedence over a device copy of the same hash
        // while this account is signed in, preserving private annotations without
        // leaking them into `Readest/Books`.
        activeWebPrivateBookHashes.add(book.hash);
      }
      privateBooks.push(book);
    }

    if (privateBooks.length === 0) {
      return deviceBooks;
    }

    try {
      for (let i = 0; i < privateBooks.length; i += COVER_CONCURRENCY) {
        await Promise.all(
          privateBooks.slice(i, i + COVER_CONCURRENCY).map(async (book) => {
            book.coverImageUrl = await BookSvc.generateCoverImageUrl(
              { fs: scopedFs, appPlatform: this.appPlatform, localBooksDir: this.localBooksDir },
              book,
            );
            book.updatedAt ??= book.lastUpdated || Date.now();
          }),
        );
      }
    } catch (error) {
      if (error instanceof PrivateStorageSessionAbortError) return deviceBooks;
      throw error;
    }
    if (getActiveWebAccountId() !== accountId || activeWebAccountEpoch !== startEpoch) {
      return deviceBooks;
    }

    const privateHashes = new Set(privateBooks.map((book) => book.hash));
    const visibleDeviceBooks = deviceBooks.filter((book) => !privateHashes.has(book.hash));
    return [...visibleDeviceBooks, ...privateBooks];
  }

  override async saveLibraryBooks(books: Book[], options?: SaveLibraryBooksOptions): Promise<void> {
    const deviceBooks = books.filter((book) => !book.nimiAccountId);
    const accountId = getActiveWebAccountId();
    const startEpoch = activeWebAccountEpoch;
    const privateBooks = accountId ? books.filter((book) => book.nimiAccountId === accountId) : [];

    if (options?.replace || deviceBooks.length > 0 || privateBooks.length === 0) {
      await super.saveLibraryBooks(deviceBooks, options);
    }

    if (!accountId || activeWebAccountId !== accountId || activeWebAccountEpoch !== startEpoch) {
      return;
    }

    if (!options?.replace && privateBooks.length === 0) {
      return;
    }

    const privatePrefix = getWebPrivateBooksSubdir(accountId);
    const libraryPath = `${privatePrefix}/${getLibraryFilename()}`;
    const scopedFs = createPrivateScopedFileSystem(this.fs, () => ({
      accountId,
      epoch: startEpoch,
    }));

    try {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const incomingPrivate = privateBooks.map(({ coverImageUrl, ...rest }) => ({
        ...rest,
        nimiAccountId: accountId,
      }));

      assertPrivateAccountActive(accountId, startEpoch);
      for (const book of incomingPrivate) {
        if (book.deletedAt) {
          activeWebPrivateBookHashes.delete(book.hash);
        } else {
          activeWebPrivateBookHashes.add(book.hash);
        }
      }

      if (options?.replace) {
        await safeSaveJSON(scopedFs, libraryPath, 'None', incomingPrivate);
        return;
      }

      const existingPrivate = await safeLoadJSON<Book[]>(scopedFs, libraryPath, 'None', []);
      assertPrivateAccountActive(accountId, startEpoch);

      const merged = new Map<string, Book>();
      for (const book of existingPrivate) merged.set(book.hash, book);
      for (const book of incomingPrivate) merged.set(book.hash, book);
      await safeSaveJSON(scopedFs, libraryPath, 'None', Array.from(merged.values()));
    } catch (error) {
      if (!(error instanceof PrivateStorageSessionAbortError)) throw error;
    }
  }

  async setCustomRootDir() {
    // No-op in web environment
  }

  async selectDirectory(mode: 'read' | 'write' = 'read'): Promise<string> {
    if (mode === 'read' && this.canReadExternalDir) {
      const { chooseReadestFolder } = await import('./nimi/desktop-folders');
      return chooseReadestFolder();
    }
    throw new Error('selectDirectory is not supported in browser');
  }

  async selectFiles(): Promise<string[]> {
    throw new Error('selectFiles is not supported in browser');
  }

  async saveFile(
    filename: string,
    content: string | ArrayBuffer | null,
    options?: {
      filePath?: string;
      mimeType?: string;
      share?: boolean;
      // Web ignores `sharePosition` — `navigator.share()` anchors itself
      // natively to the calling element on Safari / iOS.
      sharePosition?: { x: number; y: number; preferredEdge?: 'top' | 'bottom' | 'left' | 'right' };
    },
  ): Promise<boolean> {
    const mimeType = options?.mimeType || 'application/octet-stream';
    // Web has no filesystem path to read from, so `null` content (only the
    // native-only "Send" flow passes it) degrades to an empty body.
    const body = content ?? '';
    if (
      options?.share &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      let shareData: ShareData | null = null;
      try {
        const file = new File([body], filename, { type: mimeType });
        const candidate: ShareData = { files: [file], title: filename };
        if (typeof navigator.canShare !== 'function' || navigator.canShare(candidate)) {
          shareData = candidate;
        }
      } catch (error) {
        // File constructor unavailable or rejected the input; fall through to download.
        console.warn('Failed to build share file; falling back to download:', error);
      }
      if (shareData) {
        try {
          await navigator.share(shareData);
          return true;
        } catch (error) {
          // AbortError = user dismissed the sheet; respect that as an explicit
          // "don't share" choice. Any other error (e.g., NotAllowedError on
          // desktop Chrome where canShare lies about file support) means the
          // share never happened — fall through to the download fallback.
          if ((error as DOMException)?.name === 'AbortError') {
            return true;
          }
          console.warn('navigator.share failed; falling back to download:', error);
        }
      }
    }
    try {
      const blob = new Blob([body], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return true;
    } catch (error) {
      console.error('Failed to save file:', error);
      return false;
    }
  }

  // No system photo gallery on the web; callers fall back to the saveFile flow.
  async saveImageToGallery(): Promise<boolean> {
    return false;
  }

  async ask(message: string): Promise<boolean> {
    return window.confirm(message);
  }

  async openDatabase(
    schema: SchemaType,
    path: string,
    base: BaseDir,
    opts?: DatabaseOpts,
  ): Promise<DatabaseService> {
    const capturedAccountId = activeWebAccountId;
    const capturedEpoch = activeWebAccountEpoch;
    // OPFS `getFileHandle` rejects names containing path separators, and the
    // Turso WASM connector passes the whole string as a single OPFS handle
    // name without traversing directories. Flatten to a safe single segment.
    const opfsName = await this.opfsDatabaseName(path, base);
    const isPrivateDb = opfsName.startsWith(OPFS_PRIVATE_PREFIX);
    const assertSessionStillActive = () => {
      if (
        isPrivateDb &&
        (!capturedAccountId ||
          activeWebAccountId !== capturedAccountId ||
          activeWebAccountEpoch !== capturedEpoch)
      ) {
        throw new PrivateStorageSessionAbortError(
          'Nimi session changed before the private database could be opened.',
        );
      }
    };
    const { WebDatabaseService } = await import('./database/webDatabaseService');
    const db = await WebDatabaseService.open(opfsName, opts);
    const { migrate } = await import('./database/migrate');
    const { getMigrations } = await import('./database/migrations');
    try {
      assertSessionStillActive();
      await migrate(db, getMigrations(schema));
      assertSessionStillActive();
      return db;
    } catch (error) {
      await db.close().catch(() => {});
      throw error;
    }
  }

  override async installDatabase(path: string, base: BaseDir, source: File): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(await this.opfsDatabaseName(path, base), {
      create: true,
    });
    const writable = await handle.createWritable();
    await source.stream().pipeTo(writable);
  }

  private async opfsDatabaseName(path: string, base: BaseDir): Promise<string> {
    const normalizedPath = path.replace(/^[/\\]+/, '');
    if (activeWebAccountId) {
      if (base === 'Data') {
        return toOpfsDatabaseName(
          `${getWebPrivateAccountDir(activeWebAccountId)}/Data/${normalizedPath}`,
        );
      }
      if (base === 'Cache' && normalizedPath.startsWith('tts-cache/')) {
        const hash = extractFirstPathSegment(normalizedPath.slice('tts-cache/'.length));
        if (hash && activeWebPrivateBookHashes.has(hash)) {
          return toOpfsDatabaseName(
            `${getWebPrivateAccountDir(activeWebAccountId)}/Cache/${normalizedPath}`,
          );
        }
      }
    }
    const fullPath =
      base === 'Books' || base === 'None'
        ? this.fs.resolvePath(path, base).fp
        : await this.resolveFilePath(path, base);
    return toOpfsDatabaseName(fullPath);
  }

  override async databaseExists(path: string, base: BaseDir): Promise<boolean> {
    try {
      const root = await navigator.storage.getDirectory();
      await root.getFileHandle(await this.opfsDatabaseName(path, base));
      return true;
    } catch {
      return false;
    }
  }

  override async deleteDatabase(path: string, base: BaseDir): Promise<void> {
    const name = await this.opfsDatabaseName(path, base);
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name).catch(() => {});
    await root.removeEntry(`${name}-wal`).catch(() => {});
  }
}
