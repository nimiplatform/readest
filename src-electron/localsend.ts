import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { NimiElectronCommandHandler } from '@nimiplatform/kit/shell/electron/main';

const chunkLimit = 512 * 1024;
const commands = new Set([
  'Start',
  'Stop',
  'Status',
  'Devices',
  'Alive',
  'Announce',
  'Discoverable',
  'Respond',
  'CancelReceive',
  'Send',
  'CancelSend',
]);
const stopped = {
  running: false,
  alias: '',
  port: 0,
  fingerprint: '',
  deviceModel: '',
  localIps: [],
  multicastError: null,
};

export function createReadestLocalSend(executable: string, profile: string, tempDir: string) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let emit: ((name: string, payload: unknown) => void) | undefined;
  let nextRequest = 0;
  const requests = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const outgoing = new Map<string, string>();
  let sending: string[] = [];
  const incoming = new Map<string, string>();
  let staging: Promise<string> | undefined;

  function clearTransfers() {
    sending = [];
    outgoing.clear();
    incoming.clear();
    const dir = staging;
    staging = undefined;
    if (dir)
      void dir.then((root) => rm(root, { recursive: true, force: true })).catch(console.error);
  }
  async function release(files: Map<string, string>, handle: string) {
    const file = files.get(handle);
    if (file) {
      files.delete(handle);
      await rm(file, { force: true });
    }
  }
  function stop() {
    const processToStop = child;
    child = undefined;
    processToStop?.kill();
    for (const waiter of requests.values()) waiter.reject(new Error('Nearby BookDrop stopped.'));
    requests.clear();
    emit = undefined;
    clearTransfers();
  }
  function start() {
    if (child) return;
    const worker = spawn(executable, [profile], {
      stdio: 'pipe',
      windowsHide: true,
      env: {
        LANG: 'en_US.UTF-8',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    });
    child = worker;
    worker.stderr
      .setEncoding('utf8')
      .on('data', (message) => console.error('[Nearby BookDrop]', message));
    const ended = () => {
      if (child !== worker) return;
      emit?.('localsend:server-state', stopped);
      stop();
    };
    worker.once('error', ended);
    worker.once('exit', ended);
    worker.stdin.once('error', ended);
    const lines = createInterface({ input: worker.stdout.setEncoding('utf8') });
    lines.on('line', (line) => {
      if (child !== worker) return;
      try {
        const message = JSON.parse(line);
        if (message.event) {
          if (message.event === 'localsend:receive-file-done' && message.payload.path) {
            const handle = randomUUID();
            incoming.set(handle, message.payload.path);
            message.payload.path = handle;
          }
          if (message.event === 'localsend:send-end') {
            const completed = sending;
            sending = [];
            for (const handle of completed) void release(outgoing, handle).catch(console.error);
          }
          emit?.(message.event, message.payload);
          return;
        }
        const waiter = requests.get(message.id);
        if (!waiter) return;
        requests.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error));
        else waiter.resolve(message.value);
      } catch {
        ended();
      }
    });
  }
  function request(command: string, args: Record<string, unknown>) {
    const id = ++nextRequest;
    return new Promise<unknown>((resolve, reject) => {
      requests.set(id, { resolve, reject });
      child!.stdin.write(JSON.stringify({ id, command, args }) + '\n', 'utf8');
    });
  }

  const handlers: Record<string, NimiElectronCommandHandler> = {
    'readest.localsend.command': async ({ payload, sendEvent }) => {
      const method = payload.command;
      if (typeof method !== 'string' || !commands.has(method))
        throw new Error('Unknown BookDrop command.');
      emit = sendEvent;
      if (method === 'Start') start();
      if (!child) {
        if (method === 'Status') return stopped;
        if (method === 'Devices') return [];
        if (method === 'Alive' || method === 'Respond') return false;
        if (method === 'Send') throw new Error('Enable Nearby BookDrop first.');
        return;
      }
      const args: Record<string, unknown> = { ...payload };
      if (method === 'Send') {
        if (!Array.isArray(args.files)) throw new Error('Choose books to send.');
        if (sending.length) throw new Error('A transfer is already in progress.');
        const handles = args.files.map((file) => file.path);
        args.files = args.files.map((file) => {
          const filePath = outgoing.get(file.path);
          if (!filePath) throw new Error('The staged book is unavailable.');
          return { ...file, path: filePath };
        });
        sending = handles;
        try {
          return await request(method, args);
        } catch (error) {
          sending = [];
          throw error;
        }
      }
      if (method === 'Stop') {
        try {
          return await request(method, args);
        } finally {
          stop();
        }
      }
      return request(method, args);
    },
    'readest.localsend.stage': async ({ payload }) => {
      if (!child) throw new Error('Enable Nearby BookDrop first.');
      const encoded = payload.bytes;
      if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(chunkLimit / 3))
        throw new Error('Invalid book chunk.');
      const chunk = Buffer.from(encoded, 'base64');
      let id = payload.handle;
      if (!id) {
        const owner = child;
        staging ??= mkdtemp(path.join(tempDir, 'readest-bookdrop-'));
        const directory = await staging;
        if (owner !== child) throw new Error('Nearby BookDrop stopped.');
        id = randomUUID();
        outgoing.set(id as string, path.join(directory, id as string));
      }
      const filepath = typeof id === 'string' && outgoing.get(id);
      if (!filepath) throw new Error('The staged book is unavailable.');
      await writeFile(filepath, chunk, { flag: 'a', mode: 0o600 });
      return id;
    },
    'readest.localsend.release': async ({ payload }) => {
      const files = payload.direction === 'incoming' ? incoming : outgoing;
      if (typeof payload.handle !== 'string') throw new Error('Invalid transfer.');
      await release(files, payload.handle);
    },
    'readest.localsend.read': async ({ payload }) => {
      const file = typeof payload.handle === 'string' && incoming.get(payload.handle);
      const offset = payload.offset;
      if (!file || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        throw new Error('Invalid received book.');
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(chunkLimit);
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        return buf.toString('base64', 0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
  return { handlers, stop };
}
