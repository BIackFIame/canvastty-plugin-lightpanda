// Service entry (bundled to services/lightpanda.mjs). The host calls canvastty.browserEngine.openTab/closeTab for
// agents' background tabs; this plugin's own settings page calls the other methods. The service calls the host only
// to log and to send events to its page.
import { serve } from '../rpc.ts';
import { LightpandaService } from './lightpanda.ts';

let service: LightpandaService | null = null;
let resolveReady: (value: LightpandaService) => void;
const ready = new Promise<LightpandaService>(resolve => { resolveReady = resolve; });

// The engine never outlives this service: CanvasTTY stops the service on disable, uninstall, update and quit.
process.on('exit', () => service?.kill());
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

serve({
  exit: code => {
    if (!service) process.exit(code);
    void service.stop().then(() => process.exit(code), () => process.exit(1));
  },
  onInitialize: async (params, host) => {
    if (typeof params.dataDir !== 'string') throw new Error('CanvasTTY gave no data folder.');
    const created = new LightpandaService({ host, dataDir: params.dataDir });
    await created.load();
    service = created;
    resolveReady(created);
  },
  methods: {
    'canvastty.browserEngine.openTab': async params => (await ready).openTab(params),
    state: async () => (await ready).state(),
    install: async () => (await ready).install(),
    useExisting: async params => (await ready).useExisting(params),
    remove: async () => (await ready).remove(),
    setSettings: async params => (await ready).setSettings(params),
    restart: async () => (await ready).restart()
  },
  notifications: {
    'canvastty.browserEngine.closeTab': async params => (await ready).closeTab(params)
  }
});
