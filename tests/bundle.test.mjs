// The installable package as CanvasTTY runs it: file integrity, the bundled service over JSON-RPC lines with the fake
// lightpanda binary, no engine left behind after shutdown, and, when CANVASTTY_REPO points at a CanvasTTY checkout,
// the manifest against CanvasTTY's own validator and a tab through CanvasTTY's own service supervisor and CDP driver.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const root = new URL('../', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, 'canvastty.plugin.json'), 'utf8'));
const FAKE = join(root, 'tests/fixtures/fake-lightpanda.mjs');
const base = realpathSync(mkdtempSync(join(tmpdir(), 'lp-bundle-')));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const record = join(base, 'record.jsonl');
const binary = join(base, 'lightpanda');
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" --record "${record}" "$@"\n`);
chmodSync(binary, 0o755);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lastStart = () => readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1);
async function until(check, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('timed out'); await wait(30); }
}

test('coreFiles match the package bytes; the service and page are single bundled files; one small permission', () => {
  for (const file of manifest.coreFiles) {
    const bytes = readFileSync(join(root, file.path));
    assert.equal(bytes.length, file.bytes, file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, `${file.path}: run npm run build`);
  }
  for (const path of ['services/lightpanda.mjs', 'app/lightpanda.js']) assert.doesNotMatch(readFileSync(join(root, path), 'utf8'), /^import .* from ["']\.\.?\//mu, `${path} is bundled`);
  assert.equal(manifest.id, 'canvastty-lightpanda');
  assert.deepEqual(manifest.permissions, ['browser:engine']);
  assert.deepEqual(manifest.services[0].browserEngine, {
    id: 'lightpanda', title: 'Lightpanda', description: manifest.services[0].browserEngine.description, layout: false
  });
  assert.equal(manifest.coreFiles.some(file => /lightpanda-(aarch64|x86_64)/.test(file.path)), false, 'the binary is never shipped');
  assert.doesNotMatch(readFileSync(join(root, 'app/lightpanda.js'), 'utf8'), /innerHTML/u, 'the page renders text only');
  assert.match(readFileSync(join(root, 'services/lightpanda.mjs'), 'utf8'), /LIGHTPANDA_DISABLE_TELEMETRY: "true"/u);
});

test('the bundled service over JSON-RPC lines: a tab from the fake binary, then shutdown leaves no engine', async t => {
  const child = spawn(process.execPath, [join(root, 'services/lightpanda.mjs')], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: join(base, 'home') }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const waiting = new Map(); const events = [];
  let nextId = 1;
  const write = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === 'event') { events.push(message.params); return; }
    if (message.method) return;
    const waiter = waiting.get(message.id); waiting.delete(message.id);
    if (message.error) waiter?.reject(new Error(message.error.message)); else waiter?.resolve(message.result);
  });
  write({ method: 'canvastty.initialize', params: { apiVersion: 2, pluginId: manifest.id, serviceId: 'engine', dataDir: join(base, 'data-rpc'), locale: 'en', hostVersion: 'test' } });
  const request = (method, params) => new Promise((resolve, reject) => { const id = `t${nextId++}`; waiting.set(id, { resolve, reject }); write({ id, method, params }); });
  const state = await request('state', {});
  assert.equal(state.engineId, 'lightpanda');
  assert.equal(state.pinned.tag, '0.4.1');
  await assert.rejects(request('canvastty.browserEngine.openTab', { engineId: 'lightpanda', tabId: 'tab-1' }), /not installed/);
  await request('useExisting', { path: binary });
  const { webSocketUrl } = await request('canvastty.browserEngine.openTab', { engineId: 'lightpanda', tabId: 'tab-1' });
  assert.match(webSocketUrl, /^ws:\/\/127\.0\.0\.1:\d+\/$/);
  const { pid, env } = lastStart();
  assert.equal(env.LIGHTPANDA_DISABLE_TELEMETRY, 'true');
  assert.ok(alive(pid));
  write({ method: 'canvastty.browserEngine.closeTab', params: { engineId: 'lightpanda', tabId: 'tab-1' } });
  await until(async () => (await request('state', {})).process.tabs === 0);
  assert.ok(events.some(event => event.event === 'state'), 'the page gets state events');
  const exited = new Promise(resolve => child.once('exit', resolve));
  write({ method: 'canvastty.shutdown' });
  await exited;
  await until(() => !alive(pid), 3_000);
});

test('the manifest passes CanvasTTY\'s own validator (CANVASTTY_REPO)', { skip: !process.env.CANVASTTY_REPO }, async () => {
  const { validatePluginManifest } = await import(join(process.env.CANVASTTY_REPO, 'src/main/services/PluginManager.ts'));
  const checked = validatePluginManifest(manifest);
  assert.deepEqual(checked.services.map(service => service.id), ['engine']);
  assert.deepEqual(checked.services[0].browserEngine, { id: 'lightpanda', title: 'Lightpanda', description: manifest.services[0].browserEngine.description, layout: false });
  assert.deepEqual(checked.contributions.map(c => `${c.kind}:${c.id}`), ['canvas-app:settings']);
  assert.equal(checked.settingsContribution, 'settings');
});

test('through CanvasTTY\'s supervisor and CDP driver: minimal env, openTab, a page over the endpoint, stop leaves nothing (CANVASTTY_REPO)', { skip: !process.env.CANVASTTY_REPO }, async t => {
  const repo = process.env.CANVASTTY_REPO;
  const { PluginServiceSupervisor } = await import(join(repo, 'src/main/services/PluginServiceSupervisor.ts'));
  const { validatePluginManifest } = await import(join(repo, 'src/main/services/PluginManager.ts'));
  const { CdpTabDriver } = await import(join(repo, 'src/main/services/browser/CdpTabDriver.ts'));
  const checked = validatePluginManifest(manifest);
  const supervisor = new PluginServiceSupervisor({
    command: process.execPath, hostVersion: '9.9.9', locale: () => 'en', stopGraceMs: 500,
    environment: { PATH: '/usr/bin:/bin', HOME: join(base, 'home'), OPENAI_API_KEY: 'sk-must-not-pass-0000000000000000' },
    host: { storageGet: async () => null, storageSet: async () => {}, emit: () => {} }
  });
  t.after(() => supervisor.dispose());
  const entryPath = join(root, 'services/lightpanda.mjs');
  await supervisor.sync([{ pluginId: checked.id, serviceId: 'engine', root, entryPath, sha256: createHash('sha256').update(readFileSync(entryPath)).digest('hex'), dataDir: join(base, 'core-data'), permissions: checked.permissions }]);
  await until(() => supervisor.running(checked.id, 'engine'));
  await supervisor.request(checked.id, 'engine', 'useExisting', { path: binary });
  // The page cannot call the host-only method; CanvasTTY can.
  await assert.rejects(supervisor.request(checked.id, 'engine', 'canvastty.browserEngine.openTab', {}), /invalid/);
  const endpoint = await supervisor.hostCall(checked.id, 'engine', 'canvastty.browserEngine.openTab', { engineId: 'lightpanda', tabId: 'tab-9' }, 20_000);
  const driver = await CdpTabDriver.open({ url: endpoint.webSocketUrl, engine: 'lightpanda', layout: false });
  assert.equal(driver.isDestroyed(), false);
  driver.close();
  const { pid, env } = lastStart();
  assert.equal(env.OPENAI_API_KEY, undefined, 'no key reaches the engine');
  assert.equal(env.LIGHTPANDA_DISABLE_TELEMETRY, 'true');
  assert.equal(existsSync(join(base, 'core-data', 'home')), true, 'its HOME is in the plugin data folder');
  supervisor.notify(checked.id, 'engine', 'canvastty.browserEngine.closeTab', { engineId: 'lightpanda', tabId: 'tab-9' });
  await supervisor.dispose();
  await until(() => !alive(pid), 3_000);
});
