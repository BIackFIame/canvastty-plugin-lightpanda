// The Lightpanda settings page (bundled to app/lightpanda.js). It runs in CanvasTTY's sandboxed plugin frame, talks
// only to this plugin's own service, and renders every string as text.
import type { ServiceView } from '../service/lightpanda.ts';

interface PluginHost {
  onContext(listener: (context: { appearance: { locale: string } }) => void): void;
  service: {
    request(serviceId: string, method: string, params?: unknown): Promise<unknown>;
    onEvent(listener: (event: { serviceId: string; event: string; data: unknown }) => void): void;
  };
}
const host = (window as unknown as { CanvasTTYPlugin: PluginHost }).CanvasTTYPlugin;
const SERVICE = 'engine';
const IDLE = [1, 5, 15, 60];

const STRINGS = {
  en: {
    title: 'Lightpanda for agents\' background tabs',
    lead: 'When an agent opens a tab you do not look at, CanvasTTY can open it in Lightpanda, a headless browser that reads pages with far less CPU and memory than Chromium. Your own tabs always use Chromium. Screenshots, bot checks, pages Lightpanda cannot read, a crash, or showing the tab move it to Chromium by itself.',
    engine: 'Engine', notInstalled: 'Not installed.', installed: (version: string, source: string) => `Lightpanda ${version}, ${source}`,
    sources: { download: 'downloaded and verified', existing: 'your binary' } as Record<string, string>,
    install: (tag: string, mb: number) => `Install Lightpanda ${tag} (${mb} MB)`, reinstall: (tag: string) => `Install Lightpanda ${tag} again`,
    installNote: (repository: string, tag: string) => `From the official GitHub release ${repository} ${tag}. Kept only when its size and SHA-256 match the values pinned in this plugin. Stored in this plugin's data folder.`,
    downloading: (received: number, total: number) => `Downloading… ${received} of ${total} MB`,
    unsupported: (platform: string) => `Installing is not supported on ${platform} yet. You can still point to a Lightpanda binary you built or downloaded yourself.`,
    existing: 'Or use a binary you already have (full path)', use: 'Use this binary', remove: 'Remove',
    settings: 'Settings', enabled: 'Use Lightpanda for agents\' background tabs',
    blockPrivate: 'Block local and private network addresses in Lightpanda (localhost, 10.x, 192.168.x). Such pages then move to Chromium.',
    idle: 'Stop the engine after', minutes: (n: number) => `${n} min without tabs`,
    process: 'Process', states: { stopped: 'stopped', starting: 'starting', running: 'running', backoff: 'waiting to restart', failed: 'failed' } as Record<string, string>,
    processLine: (state: string, port: number | null, tabs: number) => `${state}${port ? ` on 127.0.0.1:${port}` : ''} · ${tabs} tab(s)`,
    restart: 'Restart engine',
    notes: 'Good to know',
    license: 'Lightpanda is AGPL-3.0 software by Lightpanda. This plugin (MIT) does not include it: you install it from its official release.',
    telemetry: 'Telemetry is always off: the engine runs with LIGHTPANDA_DISABLE_TELEMETRY=true, a private home folder, and no cookies, cookie jar or storage.',
    limits: 'Limits: sites behind bot walls (Cloudflare and similar), screenshots, and heavy JavaScript apps go to Chromium. There is no Chromium sandbox around Lightpanda, so it only ever gets public pages an agent asked for.'
  },
  ru: {
    title: 'Lightpanda для фоновых вкладок агентов',
    lead: 'Когда агент открывает вкладку, на которую вы не смотрите, CanvasTTY может открыть её в Lightpanda — headless-браузере, который читает страницы с гораздо меньшими затратами CPU и памяти, чем Chromium. Ваши собственные вкладки всегда в Chromium. Скриншот, проверка на бота, страница, которую Lightpanda не прочитал, падение или показ вкладки сами переводят её в Chromium.',
    engine: 'Движок', notInstalled: 'Не установлен.', installed: (version: string, source: string) => `Lightpanda ${version}, ${source}`,
    sources: { download: 'скачан и проверен', existing: 'ваш бинарник' } as Record<string, string>,
    install: (tag: string, mb: number) => `Установить Lightpanda ${tag} (${mb} МБ)`, reinstall: (tag: string) => `Установить Lightpanda ${tag} заново`,
    installNote: (repository: string, tag: string) => `Из официального релиза GitHub ${repository} ${tag}. Сохраняется, только если размер и SHA-256 совпадают с закреплёнными в плагине. Лежит в папке данных плагина.`,
    downloading: (received: number, total: number) => `Скачивание… ${received} из ${total} МБ`,
    unsupported: (platform: string) => `Установка на ${platform} пока не поддерживается. Можно указать бинарник Lightpanda, который вы собрали или скачали сами.`,
    existing: 'Или используйте уже имеющийся бинарник (полный путь)', use: 'Использовать', remove: 'Удалить',
    settings: 'Настройки', enabled: 'Использовать Lightpanda для фоновых вкладок агентов',
    blockPrivate: 'Не пускать Lightpanda на локальные и частные адреса (localhost, 10.x, 192.168.x). Такие страницы тогда переходят в Chromium.',
    idle: 'Останавливать движок через', minutes: (n: number) => `${n} мин без вкладок`,
    process: 'Процесс', states: { stopped: 'остановлен', starting: 'запускается', running: 'работает', backoff: 'ждёт перезапуска', failed: 'сбой' } as Record<string, string>,
    processLine: (state: string, port: number | null, tabs: number) => `${state}${port ? ` на 127.0.0.1:${port}` : ''} · вкладок: ${tabs}`,
    restart: 'Перезапустить движок',
    notes: 'Важно знать',
    license: 'Lightpanda — программа под AGPL-3.0 от Lightpanda. Этот плагин (MIT) её не содержит: вы устанавливаете её из официального релиза.',
    telemetry: 'Телеметрия всегда выключена: движок запускается с LIGHTPANDA_DISABLE_TELEMETRY=true, своей домашней папкой, без cookies, cookie jar и хранилища.',
    limits: 'Ограничения: сайты за защитой от ботов (Cloudflare и подобные), скриншоты и тяжёлые JavaScript-приложения уходят в Chromium. Вокруг Lightpanda нет песочницы Chromium, поэтому он получает только публичные страницы, которые попросил агент.'
  }
};

let t = STRINGS.en;
let view: ServiceView | null = null;
let error = '';
let pathDraft = '';
const app = document.getElementById('app')!;
const status = document.getElementById('status')!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Array<Node | string | null>): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = String(value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value as EventListener);
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) if (child !== null) node.append(child);
  return node;
}

async function call(method: string, params?: unknown): Promise<void> {
  error = '';
  try {
    view = await host.service.request(SERVICE, method, params) as ServiceView;
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  render();
}

const mb = (bytes: number): number => Math.round(bytes / 1_048_576);

function render(): void {
  if (!view) {
    app.replaceChildren(el('h1', {}, t.title), el('p', { className: 'muted' }, error || '…'));
    return;
  }
  const v = view;
  const installing = v.installing;
  const engine = el('section', {},
    el('h2', {}, t.engine),
    el('p', { className: 'binary' }, v.binary ? t.installed(v.binary.version, t.sources[v.binary.source] ?? v.binary.source) : t.notInstalled),
    v.binary ? el('p', { className: 'muted path' }, v.binary.path) : null,
    v.supported && v.pinned.bytes
      ? el('div', { className: 'row' },
        el('button', { name: 'install', disabled: Boolean(installing), onclick: () => void call('install') },
          v.binary?.source === 'download' ? t.reinstall(v.pinned.tag) : t.install(v.pinned.tag, mb(v.pinned.bytes))),
        installing ? el('span', { className: 'progress' }, t.downloading(mb(installing.received), mb(installing.total))) : null)
      : el('p', { className: 'muted' }, t.unsupported(v.platform)),
    v.supported ? el('p', { className: 'muted note' }, t.installNote(v.pinned.repository, v.pinned.tag)) : null,
    v.installError ? el('p', { className: 'error' }, v.installError) : null,
    el('label', { className: 'field' }, t.existing,
      el('input', { name: 'path', value: pathDraft, spellcheck: 'false', oninput: (event: Event) => { pathDraft = (event.target as HTMLInputElement).value; } })),
    el('div', { className: 'row' },
      el('button', { name: 'use', onclick: () => void call('useExisting', { path: pathDraft.trim() }) }, t.use),
      v.binary ? el('button', { name: 'remove', onclick: () => void call('remove') }, t.remove) : null)
  );
  const idle = el('select', { name: 'idle', onchange: (event: Event) => void call('setSettings', { idleMinutes: Number((event.target as HTMLSelectElement).value) }) },
    ...IDLE.map(n => el('option', { value: String(n), selected: n === v.settings.idleMinutes }, t.minutes(n))));
  const settings = el('section', {},
    el('h2', {}, t.settings),
    el('label', { className: 'check' },
      el('input', { type: 'checkbox', name: 'enabled', checked: v.settings.enabled, onchange: (event: Event) => void call('setSettings', { enabled: (event.target as HTMLInputElement).checked }) }), ` ${t.enabled}`),
    el('label', { className: 'check' },
      el('input', { type: 'checkbox', name: 'blockPrivate', checked: v.settings.blockPrivateNetworks, onchange: (event: Event) => void call('setSettings', { blockPrivateNetworks: (event.target as HTMLInputElement).checked }) }), ` ${t.blockPrivate}`),
    el('label', { className: 'field' }, t.idle, idle)
  );
  const processSection = el('section', {},
    el('h2', {}, t.process),
    el('p', { className: `process process--${v.process.state}` }, t.processLine(t.states[v.process.state] ?? v.process.state, v.process.port, v.process.tabs)),
    v.process.lastError ? el('p', { className: 'error' }, v.process.lastError) : null,
    el('button', { name: 'restart', onclick: () => void call('restart') }, t.restart)
  );
  const notes = el('section', { className: 'notes' },
    el('h2', {}, t.notes),
    el('p', {}, t.license), el('p', {}, t.telemetry), el('p', {}, t.limits));
  app.replaceChildren(el('h1', {}, t.title), el('p', { className: 'lead' }, t.lead), engine, settings, processSection, notes);
  status.textContent = error;
}

host.onContext(context => {
  t = context.appearance.locale.startsWith('ru') ? STRINGS.ru : STRINGS.en;
  render();
});
host.service.onEvent(event => {
  if (event.serviceId !== SERVICE || event.event !== 'state') return;
  view = event.data as ServiceView;
  // Typing a path must not be undone by a progress event: the input keeps its draft, only the rest re-renders.
  const focused = document.activeElement instanceof HTMLInputElement && document.activeElement.name === 'path';
  if (!focused) render();
});
void call('state');
