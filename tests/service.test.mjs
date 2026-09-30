// The engine service with a fake lightpanda binary (never the real one, never a real download): one process on
// 127.0.0.1 with telemetry off and a private HOME, reused across tabs, stopped when idle, restarted with backoff after
// a crash, refused when its binary changed; the pinned download from a local server, kept only on an exact match.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LightpandaService } from '../src/service/lightpanda.ts';
import { LIGHTPANDA_RELEASE, pinnedAsset } from '../src/service/pins.ts';

const FAKE = new URL('./fixtures/fake-lightpanda.mjs', import.meta.url).pathname;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out');
    await wait(25);
  }
}

function setup(t, options = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lp-svc-')));
  const record = join(base, 'record.jsonl');
  const binary = join(base, 'lightpanda');
  writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" --record "${record}" "$@"\n`);
  chmodSync(binary, 0o755);
  const logs = []; const events = [];
  const host = { log: (level, message) => logs.push(`${level}: ${message}`), emit: (event, data) => events.push({ event, data }), callHost: async () => null };
  const service = new LightpandaService({ host, dataDir: join(base, 'data'), stopGraceMs: 500, ...options });
  t.after(async () => { await service.stop(); service.kill(); rmSync(base, { recursive: true, force: true }); });
  const starts = () => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { base, binary, record, service, logs, events, starts };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('one process on 127.0.0.1 for all tabs, telemetry off, a private HOME, no cookie flags', async t => {
  const s = setup(t);
  await s.service.load();
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: 'a' }), /not installed/);
  const chosen = await s.service.useExisting({ path: s.binary });
  assert.equal(chosen.binary.version, '0.4.1');
  const first = await s.service.openTab({ engineId: 'lightpanda', tabId: 'tab-1' });
  const second = await s.service.openTab({ engineId: 'lightpanda', tabId: 'tab-2' });
  assert.match(first.webSocketUrl, /^ws:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(second.webSocketUrl, first.webSocketUrl, 'one process serves every tab');
  const [start] = s.starts();
  assert.equal(s.starts().length, 1);
  assert.deepEqual(start.args.slice(0, 3), ['serve', '--host', '127.0.0.1']);
  assert.ok(start.args.includes('--block-private-networks'), 'private networks blocked by default');
  assert.equal(start.args.some(arg => /cookie|storage/i.test(arg)), false, 'no cookie jar, no storage engine');
  assert.equal(start.env.LIGHTPANDA_DISABLE_TELEMETRY, 'true');
  assert.equal(start.env.HOME, join(s.base, 'data', 'home'));
  assert.equal(start.env.TMPDIR, join(s.base, 'data', 'tmp'));
  assert.equal(start.env.PATH, '/usr/bin:/bin');
  assert.deepEqual(Object.keys(start.env).filter(key => /TOKEN|KEY|SECRET/i.test(key)), []);
  const view = s.service.state();
  assert.equal(view.process.state, 'running');
  assert.equal(view.process.tabs, 2);
  assert.equal(view.telemetry, 'off');
  await assert.rejects(s.service.openTab({ engineId: 'chrome', tabId: 'x' }), /Unknown browser engine/);
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: '../x y' }), /tab id/);
});

test('stopped after the idle time without tabs; the next tab starts it again', async t => {
  const s = setup(t, { idleMs: 150 });
  await s.service.load();
  await s.service.useExisting({ path: s.binary });
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'one' });
  const { pid } = s.starts()[0];
  s.service.closeTab({ tabId: 'one' });
  await until(() => !alive(pid));
  await until(() => s.service.state().process.state === 'stopped');
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'two' });
  assert.equal(s.starts().length, 2);
});

test('a crash is restarted with backoff on the next tab; too many crashes fail until restarted', async t => {
  let now = 1_000_000;
  const s = setup(t, { restartDelaysMs: [1_000, 2_000], maxRestarts: 2, now: () => now });
  await s.service.load();
  await s.service.useExisting({ path: s.binary });
  const crash = async () => {
    writeFileSync(join(s.base, 'crash-now'), '');
    await until(() => ['backoff', 'failed'].includes(s.service.state().process.state));
    rmSync(join(s.base, 'crash-now'));
  };
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'a' });
  await crash();
  assert.equal(s.service.state().process.tabs, 0, 'its tabs are gone with it (CanvasTTY moves them to Chromium)');
  assert.match(s.service.state().process.lastError, /stopped unexpectedly.*1 tab/);
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: 'b' }), /start again in 1 s/);
  now += 1_000;
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'b' });
  await crash();
  now += 2_000;
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'c' });
  await crash();
  assert.equal(s.service.state().process.state, 'failed');
  now += 60_000;
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: 'd' }), /Restart it in the plugin settings/);
  await s.service.restart();
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'd' });
  assert.equal(s.service.state().process.state, 'running');
  assert.equal(s.starts().length, 4);
});

test('a binary that changed after it was chosen never starts; turning the engine off refuses tabs', async t => {
  const s = setup(t);
  await s.service.load();
  await s.service.useExisting({ path: s.binary });
  writeFileSync(s.binary, `${readFileSync(s.binary, 'utf8')}# changed\n`);
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: 'a' }), /changed or is gone/);
  assert.equal(s.starts().length, 0);
  await s.service.useExisting({ path: s.binary });
  await s.service.setSettings({ enabled: false });
  await assert.rejects(s.service.openTab({ engineId: 'lightpanda', tabId: 'a' }), /turned off/);
  await s.service.setSettings({ enabled: true, blockPrivateNetworks: false, idleMinutes: 15 });
  await s.service.openTab({ engineId: 'lightpanda', tabId: 'a' });
  assert.equal(s.starts()[0].args.includes('--block-private-networks'), false);
  assert.equal(s.service.state().settings.idleMinutes, 15);
  // Settings survive a restart of the service.
  const again = new LightpandaService({ host: { log() {}, emit() {}, callHost: async () => null }, dataDir: join(s.base, 'data') });
  await again.load();
  assert.deepEqual(again.state().settings, { enabled: true, blockPrivateNetworks: false, idleMinutes: 15 });
  assert.equal(again.state().binary.path, s.binary);
});

test('an existing binary must be an absolute path to an executable that answers version', async t => {
  const s = setup(t);
  await s.service.load();
  await assert.rejects(s.service.useExisting({ path: 'lightpanda' }), /full path/);
  await assert.rejects(s.service.useExisting({ path: join(s.base, 'missing') }), /no file/);
  const plain = join(s.base, 'plain.txt');
  writeFileSync(plain, 'hello');
  await assert.rejects(s.service.useExisting({ path: plain }), /not executable/);
  const liar = join(s.base, 'liar');
  writeFileSync(liar, '#!/bin/sh\necho hello\n'); chmodSync(liar, 0o755);
  await assert.rejects(s.service.useExisting({ path: liar }), /like Lightpanda/);
  assert.equal(s.service.state().binary, null);
});

async function releaseServer(t, body) {
  const server = createServer((request, response) => {
    if (request.url === '/asset') { response.writeHead(200, { 'content-length': body.length }); response.end(body); return; }
    response.writeHead(302, { location: '/asset' }); response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('install keeps the download only when size and SHA-256 match the pin; then removes it on request', async t => {
  const body = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  const origin = await releaseServer(t, body);
  const good = { ...LIGHTPANDA_RELEASE, assets: { 'test-os': { name: 'lightpanda-test', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') } } };
  const s = setup(t, { release: good, platform: 'test-os', downloadUrl: `${origin}/redirect`, downloadHosts: new Set(['127.0.0.1']), allowHttpDownload: true });
  await s.service.load();
  const started = s.service.install();
  assert.deepEqual(started.installing, { received: 0, total: body.length });
  assert.throws(() => s.service.install(), /already being installed/);
  await s.service.installed();
  const view = s.service.state();
  assert.equal(view.installError, null);
  assert.equal(view.binary.source, 'download');
  assert.equal(view.binary.path, join(s.base, 'data', 'bin', `lightpanda-${LIGHTPANDA_RELEASE.tag}`));
  assert.equal(statSync(view.binary.path).mode & 0o777, 0o755);
  const { webSocketUrl } = await s.service.openTab({ engineId: 'lightpanda', tabId: 'x' });
  assert.match(webSocketUrl, /^ws:\/\/127\.0\.0\.1:/);
  await s.service.remove();
  assert.equal(existsSync(view.binary.path), false, 'a downloaded binary is deleted on remove');
  assert.equal(s.service.state().process.state, 'stopped');
});

test('a download that does not match the pin, or comes from another host, installs nothing', async t => {
  const body = Buffer.from('not the pinned bytes');
  const origin = await releaseServer(t, body);
  const wrongHash = { ...LIGHTPANDA_RELEASE, assets: { 'test-os': { name: 'x', bytes: body.length, sha256: '0'.repeat(64) } } };
  const s = setup(t, { release: wrongHash, platform: 'test-os', downloadUrl: `${origin}/asset`, downloadHosts: new Set(['127.0.0.1']), allowHttpDownload: true });
  await s.service.load();
  s.service.install();
  await s.service.installed();
  assert.match(s.service.state().installError, /does not match the pinned release/);
  assert.equal(s.service.state().binary, null);
  assert.equal(existsSync(join(s.base, 'data', 'bin', `lightpanda-${LIGHTPANDA_RELEASE.tag}`)), false);

  const wrongSize = { ...LIGHTPANDA_RELEASE, assets: { 'test-os': { name: 'x', bytes: 3, sha256: '0'.repeat(64) } } };
  const small = setup(t, { release: wrongSize, platform: 'test-os', downloadUrl: `${origin}/asset`, downloadHosts: new Set(['127.0.0.1']), allowHttpDownload: true });
  await small.service.load();
  small.service.install();
  await small.service.installed();
  assert.match(small.service.state().installError, /bytes; the pinned release asset is 3/);

  const elsewhere = setup(t, { release: wrongHash, platform: 'test-os', downloadUrl: `${origin}/asset` });
  await elsewhere.service.load();
  elsewhere.service.install();
  await elsewhere.service.installed();
  assert.match(elsewhere.service.state().installError, /only the official GitHub release/);
});

test('pins: the official release per platform; other platforms are not supported yet', async t => {
  assert.equal(LIGHTPANDA_RELEASE.tag, '0.4.1');
  assert.equal(pinnedAsset('darwin-arm64').sha256, '99e67739ed8cf5b985af7cbfa7c76b2bab257b171b2dad21109bd74b4f3bb510');
  assert.equal(pinnedAsset('darwin-arm64').bytes, 82_963_624);
  assert.equal(pinnedAsset('win32-x64'), null);
  const s = setup(t, { platform: 'win32-x64' });
  await s.service.load();
  assert.equal(s.service.state().supported, false);
  assert.throws(() => s.service.install(), /not supported on win32-x64 yet/);
});
