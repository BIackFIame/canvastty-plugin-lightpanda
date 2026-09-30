// Getting the Lightpanda binary onto this computer, the only two ways the plugin allows: download the pinned official
// release asset (size and SHA-256 must match the pin, or nothing is kept), or use a binary the person already has
// (its SHA-256 is recorded and checked again before every start, so a replaced file never runs). The plugin never
// ships the binary.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { RELEASE_HOSTS, assetUrl, type PinnedAsset, type PinnedRelease } from './pins.ts';

export interface InstallOptions {
  release: PinnedRelease;
  asset: PinnedAsset;
  /** `<dataDir>/bin`: the binary lands here as `lightpanda-<tag>`. */
  binDir: string;
  fetch?: typeof fetch;
  /** Tests only: the asset URL and the hosts it may come from. */
  url?: string;
  hosts?: ReadonlySet<string>;
  allowHttp?: boolean;
  onProgress?(received: number, total: number): void;
  signal?: AbortSignal;
}

export interface InstalledBinary {
  path: string;
  sha256: string;
  bytes: number;
}

/** Streams the pinned asset to a private temporary file, checks size and digest, then makes it executable. */
export async function downloadPinned(options: InstallOptions): Promise<InstalledBinary> {
  const { asset, release, binDir } = options;
  const url = options.url ?? assetUrl(asset, release);
  const hosts = options.hosts ?? RELEASE_HOSTS;
  checkSource(url, hosts, options.allowHttp === true);
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  const target = join(binDir, `lightpanda-${release.tag}`);
  const partial = `${target}.partial-${process.pid}-${Date.now()}`;
  const response = await (options.fetch ?? fetch)(url, { redirect: 'follow', ...(options.signal ? { signal: options.signal } : {}) });
  // Redirects are followed, but the bytes must come from GitHub's release hosts.
  checkSource(response.url || url, hosts, options.allowHttp === true);
  if (!response.ok || !response.body) throw new Error(`The download failed: HTTP ${response.status}.`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 0 && declared !== asset.bytes) {
    throw new Error(`The download is ${declared} bytes; the pinned release asset is ${asset.bytes}.`);
  }
  const hash = createHash('sha256');
  let received = 0;
  const file = await open(partial, 'wx', 0o600);
  try {
    const reader = response.body.getReader();
    let lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > asset.bytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('The download is larger than the pinned release asset.');
      }
      hash.update(value);
      await file.write(value);
      if (received - lastReport >= 4 * 1024 * 1024) {
        lastReport = received;
        options.onProgress?.(received, asset.bytes);
      }
    }
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(partial, { force: true });
    throw error;
  }
  await file.close();
  const digest = hash.digest('hex');
  if (received !== asset.bytes || digest !== asset.sha256) {
    await rm(partial, { force: true });
    throw new Error(`The download does not match the pinned release (${received} bytes, SHA-256 ${digest.slice(0, 12)}…); nothing was installed.`);
  }
  await chmod(partial, 0o755);
  await rename(partial, target);
  options.onProgress?.(received, asset.bytes);
  return { path: target, sha256: digest, bytes: received };
}

function checkSource(value: string, hosts: ReadonlySet<string>, allowHttp: boolean): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The download address is invalid.');
  }
  const secure = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
  if (!secure || !hosts.has(url.hostname) || url.username || url.password) {
    throw new Error(`Refusing to download from ${url.protocol}//${url.hostname}: only the official GitHub release is allowed.`);
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** A binary the person points to: an absolute path to a regular executable file that answers `version`. */
export async function inspectBinary(path: unknown, environment: NodeJS.ProcessEnv): Promise<InstalledBinary & { version: string }> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.length > 1_024) throw new Error('Give the full path to the lightpanda binary.');
  const link = await lstat(path).catch(() => null);
  if (!link) throw new Error('There is no file at that path.');
  const info = await stat(path);
  if (!info.isFile()) throw new Error('That path is not a file.');
  if ((info.mode & 0o111) === 0) throw new Error('That file is not executable.');
  const version = await new Promise<string>((resolve, reject) => {
    execFile(path, ['version'], { env: environment, timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(new Error('That file does not answer `version` like Lightpanda.'));
      else resolve(String(stdout).trim().split('\n')[0]!.slice(0, 40));
    });
  });
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('That file does not answer `version` like Lightpanda.');
  return { path, sha256: await sha256File(path), bytes: info.size, version };
}
