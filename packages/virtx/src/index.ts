/**
 * virtx provider: sandboxes are virtx micro-VMs, reached through `@brekkylab/virtx`.
 *
 * With a `url` (or `VIRTX_URL`) it reaches a virtx server over HTTP, virtx cloud or one of
 * your own, with `apiKey` (or `VIRTX_API_KEY`) as its bearer token. Without one it starts
 * `virtx-stdio` on this machine and runs the sandboxes here.
 */

import { defineProvider, escapeShellArg, isUnifiedVolumeMounts, resolveVolumeRef } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';
import { Client, VirtxError } from '@brekkylab/virtx';
import type { Sandbox, SandboxCreateOptions, VolumeMount } from '@brekkylab/virtx';

const DEFAULT_IMAGE = 'node:22-trixie';
const DEFAULT_TIMEOUT_MS = 300_000;

export interface VirtxConfig {
  /** A virtx server's base URL; without one, a local `virtx-stdio` is started. */
  url?: string;
  /** A bearer token for `url`: a virtx cloud API key. */
  apiKey?: string;
  /** The project every request is in, the key's own without one. */
  project?: string;
  /** The `virtx-stdio` to start without a `url`; the library fetches its own without one. */
  stdio?: string;
  /** The image a sandbox boots from without `image` or `templateId`; `node:22-trixie` without one. */
  image?: string;
  vcpus?: number;
  memoryMiB?: number;
  diskGib?: number;
  timeout?: number;
}

interface VirtxInstance {
  sandbox: Sandbox;
  instanceId: string;
  createdAt: Date;
  /** `envs` given at create, exported before every command. */
  envs?: Record<string, string>;
}

interface Session {
  client: Client;
  /** One pull per image per session, shared by concurrent creates. */
  images: Map<string, Promise<void>>;
  /** Sandboxes made through this session, so destroy needs no lookup. */
  sandboxes: Map<string, Sandbox>;
}

const sessions = new Map<string, Session>();

function resolved(config: VirtxConfig): VirtxConfig {
  return {
    ...config,
    url: config.url ?? process.env.VIRTX_URL,
    apiKey: config.apiKey ?? process.env.VIRTX_API_KEY,
    project: config.project ?? process.env.VIRTX_PROJECT,
    stdio: config.stdio ?? process.env.VIRTX_STDIO,
  };
}

/** One client per server: a local one is one `virtx-stdio`, shared by every sandbox. */
function session(config: VirtxConfig): Session {
  const c = resolved(config);
  const key = JSON.stringify([c.url ?? null, c.apiKey ?? null, c.project ?? null, c.stdio ?? null]);
  let s = sessions.get(key);
  if (!s) {
    const client = c.url
      ? Client.connect(c.url, c.apiKey ? { type: 'bearer', token: c.apiKey } : null, c.project ?? null)
      : Client.spawn(c.stdio ?? null);
    s = { client, images: new Map(), sandboxes: new Map() };
    sessions.set(key, s);
  }
  return s;
}

/** Pull `image`, once however many creates find it missing at once. */
function pull(s: Session, image: string): Promise<void> {
  let pending = s.images.get(image);
  if (!pending) {
    pending = s.client
      .pullImage(image)
      .complete()
      .then(() => undefined);
    pending.catch(() => s.images.delete(image));
    s.images.set(image, pending);
  }
  return pending;
}

/** Make a sandbox of `image`, pulling it first if the server has no image tagged so. */
async function createSandbox(s: Session, image: string, args: SandboxCreateOptions): Promise<Sandbox> {
  try {
    return await s.client.createSandbox(image, args);
  } catch (error) {
    if (!(error instanceof VirtxError) || error.status !== 404) throw error;
    await pull(s, image);
    return s.client.createSandbox(image, args);
  }
}

/** A file's text, whole: one that is not UTF-8 is refused, and a byte order mark is kept. */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A computesdk path as a virtx one: relative to the root, which is the commands' cwd. */
function rootPath(path: string): string {
  return path.replace(/^\/+/, '');
}

function shellCommand(command: string, options: RunCommandOptions | undefined, envs?: Record<string, string>): string {
  let full = command;
  if (options?.cwd) full = `cd "${escapeShellArg(options.cwd)}" && ${full}`;
  if (options?.background) full = `nohup sh -c '${full.replace(/'/g, `'\\''`)}' > /dev/null 2>&1 &`;
  const env = { ...envs, ...options?.env };
  const exports = Object.entries(env).map(([k, v]) => `export ${k}="${escapeShellArg(String(v))}";`).join(' ');
  return exports ? `${exports} ${full}` : full;
}

export const virtx = defineProvider<VirtxInstance, VirtxConfig>({
  name: 'virtx',
  methods: {
    instances: {
      create: async (config: VirtxConfig, options?: CreateInstanceOptions) => {
        const s = session(config);
        const opts = options ?? {};
        const image = opts.image ?? opts.templateId ?? opts.snapshotId ?? config.image ?? DEFAULT_IMAGE;

        const args: SandboxCreateOptions = {};
        const vcpus = opts.vcpus ?? config.vcpus;
        const memoryMib = opts.memoryMiB ?? opts.memory ?? config.memoryMiB;
        const diskGib = opts.diskGib ?? config.diskGib;
        if (vcpus !== undefined) args.vcpus = vcpus;
        if (memoryMib !== undefined) args.memoryMib = memoryMib;
        if (diskGib !== undefined) args.diskGib = diskGib;
        if (opts.name) args.name = opts.name;
        if (Array.isArray(opts.ports) && opts.ports.length > 0) {
          args.ports = opts.ports;
        }
        // Volumes mount as the sandbox is made: each by its name, at its path. Entries in virtx's own
        // shape pass as they are: `{ path }`, with no volume, is a directory of the sandbox's own
        // disk outside its overlay root, where Docker's storage or another overlay goes.
        if (isUnifiedVolumeMounts(opts.volumes)) {
          args.volumes = opts.volumes.map((m) => {
            const ref = resolveVolumeRef(m.volume);
            return { volume: ref.name ?? ref.id!, path: m.mountPath, readonly: m.readOnly };
          });
        } else if (opts.volumes) {
          args.volumes = opts.volumes as unknown as VolumeMount[];
        }

        const sandbox = await createSandbox(s, image, args);
        s.sandboxes.set(sandbox.id, sandbox);
        const instance: VirtxInstance = { sandbox, instanceId: sandbox.id, createdAt: new Date(), envs: opts.envs };
        return { instance, instanceId: sandbox.id };
      },

      getById: async (config: VirtxConfig, instanceId: string) => {
        try {
          const sandbox = await session(config).client.getSandbox(instanceId);
          return { instance: { sandbox, instanceId, createdAt: new Date() }, instanceId };
        } catch {
          return null;
        }
      },

      list: async (config: VirtxConfig) => {
        const sandboxes = await session(config).client.listSandbox();
        return sandboxes.map((sandbox) => ({
          instance: { sandbox, instanceId: sandbox.id, createdAt: new Date() },
          instanceId: sandbox.id,
        }));
      },

      destroy: async (config: VirtxConfig, instanceId: string) => {
        const s = session(config);
        try {
          const sandbox = s.sandboxes.get(instanceId) ?? (await s.client.getSandbox(instanceId));
          await sandbox.remove();
        } catch {
          /* already removed */
        } finally {
          s.sandboxes.delete(instanceId);
        }
      },

      runCommand: async (instance: VirtxInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        let stdout = '';
        let stderr = '';
        let exitCode = 127;
        try {
          const cmd = ['sh', '-c', shellCommand(command, options, instance.envs)];
          const job = instance.sandbox.exec(cmd, options?.timeout ? { timeoutMs: options.timeout } : undefined);
          // Each entry is a line without its line ending, as the protocol sends it.
          for await (const entry of job) {
            if ('stdout' in entry) {
              stdout += `${entry.stdout}\n`;
              options?.onStdout?.(`${entry.stdout}\n`);
            } else if ('stderr' in entry) {
              stderr += `${entry.stderr}\n`;
              options?.onStderr?.(`${entry.stderr}\n`);
            } else if ('end' in entry) {
              exitCode = entry.end.code;
            }
          }
        } catch (error) {
          stderr += error instanceof Error ? error.message : String(error);
        }
        return { stdout, stderr, exitCode, durationMs: Date.now() - start };
      },

      getInfo: async (instance: VirtxInstance): Promise<InstanceInfo> => ({
        id: instance.instanceId,
        provider: 'virtx',
        status: instance.sandbox.error ? 'error' : instance.sandbox.running ? 'running' : 'stopped',
        createdAt: instance.createdAt,
        timeout: DEFAULT_TIMEOUT_MS,
        metadata: { image: instance.sandbox.image },
      }),

      getUrl: async (instance: VirtxInstance, options: { port: number; protocol?: string }): Promise<string> => {
        const port = instance.sandbox.ports?.find((p) => p.port === options.port);
        if (!port?.url) {
          throw new Error(`virtx opens a port only as a sandbox is made: create it with ports: [${options.port}]`);
        }
        if (!options.protocol) return port.url;
        const url = new URL(port.url);
        url.protocol = `${options.protocol}:`;
        return url.toString();
      },

      filesystem: {
        readFile: async (instance: VirtxInstance, path: string): Promise<string> =>
          utf8.decode(await instance.sandbox.readFile(rootPath(path))),
        writeFile: async (instance: VirtxInstance, path: string, content: string): Promise<void> => {
          const p = rootPath(path);
          const bytes = Buffer.from(content);
          try {
            await instance.sandbox.writeFile(p, bytes);
          } catch (error) {
            // Refused `409` where its directory is missing: made only then, as most writes find it.
            const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
            if (!parent || !(error instanceof VirtxError) || error.status !== 409) throw error;
            await instance.sandbox.createDirAll(parent);
            await instance.sandbox.writeFile(p, bytes);
          }
        },
        mkdir: async (instance: VirtxInstance, path: string): Promise<void> =>
          instance.sandbox.createDirAll(rootPath(path)),
        readdir: async (instance: VirtxInstance, path: string): Promise<FileEntry[]> => {
          const entries = await instance.sandbox.readDir(rootPath(path));
          return entries.map((e) => ({
            name: e.name,
            type: e.metadata.isDir ? ('directory' as const) : ('file' as const),
            size: e.metadata.size,
            modified: e.metadata.modified !== undefined ? new Date(e.metadata.modified * 1000) : undefined,
          }));
        },
        exists: async (instance: VirtxInstance, path: string): Promise<boolean> =>
          instance.sandbox.exists(rootPath(path)),
        remove: async (instance: VirtxInstance, path: string): Promise<void> =>
          instance.sandbox.removeFile(rootPath(path), true),
      },
    },
    volume: {
      create: async (config: VirtxConfig, options: { name?: string }) => {
        const volume = await session(config).client.createVolume(options.name);
        return { id: volume.name, name: volume.name, native: volume };
      },
      get: async (config: VirtxConfig, name: string) => {
        try {
          const volume = await session(config).client.getVolume(name);
          return { id: volume.name, name: volume.name, native: volume };
        } catch (error) {
          if (error instanceof VirtxError && error.status === 404) return null;
          throw error;
        }
      },
      list: async (config: VirtxConfig) => {
        const volumes = await session(config).client.listVolume();
        return volumes.map((volume) => ({ id: volume.name, name: volume.name, native: volume }));
      },
      delete: async (config: VirtxConfig, name: string) => {
        try {
          await (await session(config).client.getVolume(name)).remove();
        } catch (error) {
          if (!(error instanceof VirtxError) || error.status !== 404) throw error;
        }
      },
    },
  },
});

// The session to `VIRTX_URL`, made as this module is imported and its connection opened by one
// request that changes nothing, a lookup of no sandbox: what the first create would otherwise
// pay -- loading the client library, DNS, TCP and TLS -- is paid before any is timed, as other
// providers here open their connections. Nothing without both variables; a failure is the first
// create's to meet.
if (process.env.VIRTX_URL && process.env.VIRTX_API_KEY) {
  try {
    session({}).client.getSandbox('sbx_none').catch(() => {});
  } catch {
    // The first create makes its session again, and says why.
  }
}

export default virtx;
