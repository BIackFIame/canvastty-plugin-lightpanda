// The Lightpanda engine service: settings, the install flows, and one supervised `lightpanda serve` process that
// hands CanvasTTY a local CDP WebSocket per agent background tab (canvastty.browserEngine.openTab). The process is
// bound to 127.0.0.1 on a random free port, runs with telemetry always off and a private HOME in the plugin's data
// folder, is started on the first tab, restarted with backoff after a crash (on the next tab), and stopped when no
// tab has used it for a while. It never gets cookies, a cookie jar or a storage engine.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { Host } from '../rpc.ts';
import { downloadPinned, inspectBinary, sha256File } from './install.ts';
import { LIGHTPANDA_RELEASE, pinnedAsset, platformKey, type PinnedRelease } from './pins.ts';

export const ENGINE_ID = 'lightpanda';

export interface BinaryRecord {
  source: 'download' | 'existing';
  path: string;
  sha256: string;
  bytes: number;
  version: string;
}

export interface Settings {
  /** Offer Lightpanda for agents' background tabs. */
  enabled: boolean;
  /** Pass --block-private-networks: pages cannot reach localhost or private addresses (Chromium tabs still can). */
  blockPrivateNetworks: boolean;
  /** Stop the process after this many minutes without tabs. */
  idleMinutes: number;
  binary: BinaryRecord | null;
}

export type ProcessState = 'stopped' | 'starting' | 'running' | 'backoff' | 'failed';

export interface ServiceView {
  engineId: string;
  platform: string;
  supported: boolean;
  pinned: { tag: string; repository: string; asset: string | null; bytes: number | null; sha256: string | null };
  settings: Omit<Settings, 'binary'>;
  binary: BinaryRecord | null;
  process: { state: ProcessState; port: number | null; tabs: number; restarts: number; lastError: string | null };
  installing: { received: number; total: number } | null;
  /** Why the last install failed, until the next one starts. */
  installError: string | null;
  telemetry: 'off';
}

export interface LightpandaServiceOptions {
  host: Host;
  dataDir: string;
  release?: PinnedRelease;
  platform?: string;
  /** Tests only. */
  fetch?: typeof fetch;
  downloadUrl?: string;
  downloadHosts?: ReadonlySet<string>;
  allowHttpDownload?: boolean;
  idleMs?: number;
  restartDelaysMs?: readonly number[];
  maxRestarts?: number;
  restartWindowMs?: number;
  startTimeoutMs?: number;
  stopGraceMs?: number;
  maxTabs?: number;
  now?: () => number;
}

const DEFAULT_SETTINGS: Omit<Settings, 'binary'> = { enabled: true, blockPrivateNetworks: true, idleMinutes: 5 };
const IDLE_CHOICES = [1, 5, 15, 60];
const RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60_000;
const START_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 2_000;
/** Lightpanda serves one page per CDP connection; 16 is its default connection limit. */
const MAX_TABS = 16;
const MAX_LOG_LINES_PER_START = 200;
const TAB_ID = /^[A-Za-z0-9._-]{1,128}$/;

export class LightpandaService {
  private readonly host: Host;
  private readonly dataDir: string;
  private readonly release: PinnedRelease;
  private readonly platform: string;
  private readonly options: LightpandaServiceOptions;
  private readonly now: () => number;
  private settings: Settings = { ...DEFAULT_SETTINGS, binary: null };
  private child: ChildProcess | null = null;
  private port: number | null = null;
  private processState: ProcessState = 'stopped';
  private starting: Promise<number> | null = null;
  private stopping: Promise<void> | null = null;
  private readonly tabs = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private crashes: number[] = [];
  private restarts = 0;
  private nextStartAt = 0;
  private lastError: string | null = null;
  private installing: { received: number; total: number } | null = null;
  private installError: string | null = null;
  private installRun: Promise<void> | null = null;

  constructor(options: LightpandaServiceOptions) {
    this.options = options;
    this.host = options.host;
    this.dataDir = options.dataDir;
    this.release = options.release ?? LIGHTPANDA_RELEASE;
    this.platform = options.platform ?? platformKey();
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      const saved = JSON.parse(await readFile(this.settingsPath, 'utf8')) as Partial<Settings>;
      this.settings = normalizeSettings(saved);
    } catch {
      this.settings = { ...DEFAULT_SETTINGS, binary: null };
    }
  }

  state(): ServiceView {
    const asset = pinnedAsset(this.platform, this.release);
    const { binary, ...settings } = this.settings;
    return {
      engineId: ENGINE_ID,
      platform: this.platform,
      supported: asset !== null,
      pinned: { tag: this.release.tag, repository: this.release.repository, asset: asset?.name ?? null, bytes: asset?.bytes ?? null, sha256: asset?.sha256 ?? null },
      settings,
      binary: binary ? { ...binary } : null,
      process: { state: this.processState, port: this.processState === 'running' ? this.port : null, tabs: this.tabs.size, restarts: this.restarts, lastError: this.lastError },
      installing: this.installing ? { ...this.installing } : null,
      installError: this.installError,
      telemetry: 'off'
    };
  }

  /**
   * Starts downloading the pinned official release for this platform; it is kept only when size and SHA-256 match.
   * Answers at once (a download outlasts a page request): progress and the result arrive as `state` events.
   */
  install(): ServiceView {
    const asset = pinnedAsset(this.platform, this.release);
    if (!asset) throw new Error(`Lightpanda is not supported on ${this.platform} yet.`);
    if (this.installing) throw new Error('Lightpanda is already being installed.');
    this.installing = { received: 0, total: asset.bytes };
    this.installError = null;
    this.installRun = this.download(asset).catch((error: unknown) => {
      this.installError = error instanceof Error ? error.message : String(error);
      this.host.log('error', `Install failed: ${this.installError}`);
    }).finally(() => {
      this.installing = null;
      this.installRun = null;
      this.changed();
    });
    this.changed();
    return this.state();
  }

  /** Resolves when the install in progress (if any) ended. */
  installed(): Promise<void> {
    return this.installRun ?? Promise.resolve();
  }

  private async download(asset: NonNullable<ReturnType<typeof pinnedAsset>>): Promise<void> {
    {
      const installed = await downloadPinned({
        release: this.release,
        asset,
        binDir: join(this.dataDir, 'bin'),
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        ...(this.options.downloadUrl ? { url: this.options.downloadUrl } : {}),
        ...(this.options.downloadHosts ? { hosts: this.options.downloadHosts } : {}),
        ...(this.options.allowHttpDownload ? { allowHttp: true } : {}),
        onProgress: (received, total) => {
          this.installing = { received, total };
          this.changed();
        }
      });
      await this.replaceBinary({ source: 'download', path: installed.path, sha256: installed.sha256, bytes: installed.bytes, version: this.release.tag });
      this.host.log('info', `Installed Lightpanda ${this.release.tag} (${asset.name}, SHA-256 verified).`);
    }
  }

  /** Uses a binary the person already has; its SHA-256 is recorded and checked before every start. */
  async useExisting(params: Record<string, unknown>): Promise<ServiceView> {
    await mkdir(join(this.dataDir, 'home'), { recursive: true, mode: 0o700 });
    const found = await inspectBinary(params.path, this.engineEnvironment());
    await this.replaceBinary({ source: 'existing', path: found.path, sha256: found.sha256, bytes: found.bytes, version: found.version });
    if (found.version !== this.release.tag) this.host.log('warn', `Using Lightpanda ${found.version}; this plugin was tested with ${this.release.tag}.`);
    return this.state();
  }

  /** Forgets the binary; a downloaded one is deleted, one the person pointed to is left where it is. */
  async remove(): Promise<ServiceView> {
    await this.stop();
    const binary = this.settings.binary;
    if (binary?.source === 'download') await rm(binary.path, { force: true });
    this.settings = { ...this.settings, binary: null };
    await this.save();
    this.changed();
    return this.state();
  }

  async setSettings(params: Record<string, unknown>): Promise<ServiceView> {
    const next = normalizeSettings({ ...this.settings, ...pick(params) });
    const restart = next.blockPrivateNetworks !== this.settings.blockPrivateNetworks;
    this.settings = next;
    await this.save();
    // New flags apply to the next start; an idle process is restarted right away.
    if ((restart || !next.enabled) && this.tabs.size === 0) await this.stop();
    if (this.tabs.size === 0) this.scheduleIdle();
    this.changed();
    return this.state();
  }

  /** Clears a crash backoff or a failure and stops the process; the next tab starts it again. */
  async restart(): Promise<ServiceView> {
    this.crashes = [];
    this.nextStartAt = 0;
    this.lastError = null;
    await this.stop();
    if (this.processState === 'failed' || this.processState === 'backoff') this.processState = 'stopped';
    this.changed();
    return this.state();
  }

  /** canvastty.browserEngine.openTab: the local CDP endpoint for one agent background tab. */
  async openTab(params: Record<string, unknown>): Promise<{ webSocketUrl: string }> {
    if (params.engineId !== ENGINE_ID) throw new Error('Unknown browser engine.');
    if (typeof params.tabId !== 'string' || !TAB_ID.test(params.tabId)) throw new Error('The tab id is invalid.');
    if (!this.settings.enabled) throw new Error('Lightpanda is turned off in its settings.');
    if (!this.settings.binary) throw new Error('Lightpanda is not installed.');
    if (!this.tabs.has(params.tabId) && this.tabs.size >= (this.options.maxTabs ?? MAX_TABS)) {
      throw new Error('Lightpanda has as many tabs open as it serves.');
    }
    const port = await this.ensureRunning();
    this.tabs.add(params.tabId);
    this.clearIdle();
    this.changed();
    return { webSocketUrl: `ws://127.0.0.1:${port}/` };
  }

  /** canvastty.browserEngine.closeTab (a notification). */
  closeTab(params: Record<string, unknown>): void {
    if (typeof params.tabId !== 'string' || !this.tabs.delete(params.tabId)) return;
    if (this.tabs.size === 0) this.scheduleIdle();
    this.changed();
  }

  /** Synchronous last resort when the service process exits: the engine never outlives it. */
  kill(): void {
    this.clearIdle();
    try {
      this.child?.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }

  async stop(): Promise<void> {
    this.clearIdle();
    const child = this.child;
    if (!child) {
      if (this.processState === 'running' || this.processState === 'starting') this.processState = 'stopped';
      return;
    }
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
      const done = await Promise.race([exited.then(() => true), delay(grace).then(() => false)]);
      if (!done) {
        child.kill('SIGKILL');
        await Promise.race([exited, delay(grace)]);
      }
    })().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async ensureRunning(): Promise<number> {
    if (this.processState === 'running' && this.child && this.port !== null) return this.port;
    if (this.starting) return this.starting;
    if (this.processState === 'failed') throw new Error(`${this.lastError ?? 'Lightpanda failed.'} Restart it in the plugin settings.`);
    const wait = this.nextStartAt - this.now();
    if (wait > 0) throw new Error(`Lightpanda stopped unexpectedly; it can start again in ${Math.ceil(wait / 1000)} s.`);
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<number> {
    const binary = this.settings.binary!;
    this.processState = 'starting';
    this.changed();
    try {
      if (await sha256File(binary.path).catch(() => null) !== binary.sha256) {
        throw new Error('The Lightpanda binary changed or is gone since it was set up; install it again or point to it again.');
      }
      const environment = this.engineEnvironment();
      for (const directory of [environment.HOME!, environment.TMPDIR!, environment.XDG_CACHE_HOME!, environment.XDG_CONFIG_HOME!]) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
      }
      const port = await freePort();
      const args = [
        'serve', '--host', '127.0.0.1', '--port', String(port),
        '--log-level', 'warn',
        '--http-timeout', '15000',
        '--cdp-max-connections', String(this.options.maxTabs ?? MAX_TABS),
        ...(this.settings.blockPrivateNetworks ? ['--block-private-networks'] : [])
      ];
      const child = spawn(binary.path, args, { cwd: environment.HOME, env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      this.port = port;
      let lines = 0;
      const forward = (chunk: Buffer): void => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim() || lines >= MAX_LOG_LINES_PER_START) continue;
          lines += 1;
          this.host.log('warn', `lightpanda: ${line.slice(0, 300)}`);
        }
      };
      child.stdout?.on('data', forward);
      child.stderr?.on('data', forward);
      const exited = new Promise<never>((_resolve, reject) => {
        child.once('error', (error) => reject(new Error(`Lightpanda could not start: ${error.message}`)));
        child.once('exit', (code, signal) => reject(new Error(`Lightpanda exited while starting (${signal ?? `code ${code}`}).`)));
      });
      child.once('exit', (code, signal) => this.exited(child, code, signal));
      child.once('error', () => this.exited(child, null, null));
      await Promise.race([waitForEndpoint(port, this.options.startTimeoutMs ?? START_TIMEOUT_MS), exited]);
      exited.catch(() => undefined);
      this.processState = 'running';
      this.lastError = null;
      this.host.log('info', `Lightpanda started on 127.0.0.1:${port} (pid ${child.pid ?? '?'}), telemetry off.`);
      this.changed();
      return port;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.kill();
      if (this.processState === 'starting') this.processState = 'stopped';
      this.changed();
      throw error;
    }
  }

  private exited(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.port = null;
    this.clearIdle();
    const hadTabs = this.tabs.size;
    this.tabs.clear();
    if (this.stopping || this.processState === 'starting' && this.lastError) {
      this.processState = 'stopped';
      this.changed();
      return;
    }
    if (this.processState !== 'running') {
      this.processState = 'stopped';
      this.changed();
      return;
    }
    const now = this.now();
    this.crashes = this.crashes.filter((at) => now - at < (this.options.restartWindowMs ?? RESTART_WINDOW_MS));
    this.crashes.push(now);
    this.lastError = `Lightpanda stopped unexpectedly (${signal ?? `code ${code}`})${hadTabs ? `; its ${hadTabs} tab(s) continue in Chromium` : ''}.`;
    if (this.crashes.length > (this.options.maxRestarts ?? MAX_RESTARTS)) {
      this.processState = 'failed';
      this.host.log('error', `${this.lastError} It stopped too often and will not start again until you restart it.`);
    } else {
      const delays = this.options.restartDelaysMs ?? RESTART_DELAYS_MS;
      const wait = delays[Math.min(this.crashes.length - 1, delays.length - 1)] ?? 1_000;
      this.nextStartAt = now + wait;
      this.restarts += 1;
      this.processState = 'backoff';
      this.host.log('warn', `${this.lastError} The next tab starts it again after ${Math.round(wait / 1000)} s.`);
    }
    this.changed();
  }

  private scheduleIdle(): void {
    this.clearIdle();
    if (!this.child) return;
    const idleMs = this.options.idleMs ?? this.settings.idleMinutes * 60_000;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.tabs.size > 0) return;
      this.host.log('info', 'Lightpanda stopped: no tab used it for a while.');
      void this.stop().then(() => this.changed());
    }, idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** What the engine process sees: telemetry off, a private HOME, temp and cache in the data folder, a bare PATH. */
  private engineEnvironment(): NodeJS.ProcessEnv {
    const home = join(this.dataDir, 'home');
    return {
      LIGHTPANDA_DISABLE_TELEMETRY: 'true',
      HOME: home,
      TMPDIR: join(this.dataDir, 'tmp'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8'
    };
  }

  private async replaceBinary(binary: BinaryRecord): Promise<void> {
    await this.stop();
    const previous = this.settings.binary;
    this.settings = { ...this.settings, binary };
    await this.save();
    if (previous?.source === 'download' && previous.path !== binary.path) await rm(previous.path, { force: true });
    this.crashes = [];
    this.nextStartAt = 0;
    this.lastError = null;
    if (this.processState === 'failed' || this.processState === 'backoff') this.processState = 'stopped';
    this.changed();
  }

  private get settingsPath(): string {
    return join(this.dataDir, 'settings.json');
  }

  private async save(): Promise<void> {
    const temporary = `${this.settingsPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.settings, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.settingsPath);
  }

  private changed(): void {
    this.host.emit('state', this.state());
  }
}

function pick(params: Record<string, unknown>): Partial<Settings> {
  const next: Partial<Settings> = {};
  if (typeof params.enabled === 'boolean') next.enabled = params.enabled;
  if (typeof params.blockPrivateNetworks === 'boolean') next.blockPrivateNetworks = params.blockPrivateNetworks;
  if (typeof params.idleMinutes === 'number') next.idleMinutes = params.idleMinutes;
  return next;
}

function normalizeSettings(value: Partial<Settings>): Settings {
  const binary = value.binary;
  const validBinary = binary && typeof binary === 'object'
    && (binary.source === 'download' || binary.source === 'existing')
    && typeof binary.path === 'string' && typeof binary.sha256 === 'string' && /^[0-9a-f]{64}$/.test(binary.sha256)
    && typeof binary.bytes === 'number' && typeof binary.version === 'string';
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : DEFAULT_SETTINGS.enabled,
    blockPrivateNetworks: typeof value.blockPrivateNetworks === 'boolean' ? value.blockPrivateNetworks : DEFAULT_SETTINGS.blockPrivateNetworks,
    idleMinutes: IDLE_CHOICES.includes(value.idleMinutes as number) ? value.idleMinutes as number : DEFAULT_SETTINGS.idleMinutes,
    binary: validBinary ? { source: binary.source, path: binary.path, sha256: binary.sha256, bytes: binary.bytes, version: binary.version.slice(0, 40) } : null
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('No free local port.'))));
    });
  });
}

async function waitForEndpoint(port: number, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
    } catch {
      // Not listening yet.
    }
    if (Date.now() > end) throw new Error('Lightpanda did not open its CDP endpoint in time.');
    await delay(40);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { IDLE_CHOICES };
