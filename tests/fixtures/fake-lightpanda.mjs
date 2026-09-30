// A fake `lightpanda` binary for tests (never the real one): `version` prints 0.4.1; `serve --host H --port P`
// records its arguments and environment, answers /json/version, and accepts CDP WebSocket connections that create and
// attach one page. It exits when a `crash-now` file appears next to its record file, and on SIGTERM.
// Run through a small wrapper: fake-lightpanda.mjs --record <file> <lightpanda arguments…>
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
const record = argv[0] === '--record' ? argv[1] : null;
const args = record ? argv.slice(2) : argv;
if (args[0] === 'version') {
  process.stdout.write('0.4.1\n');
  process.exit(0);
}
if (args[0] !== 'serve') process.exit(2);
const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const host = option('--host') ?? '127.0.0.1';
const port = Number(option('--port') ?? 9222);
const env = {};
for (const key of Object.keys(process.env).sort()) env[key] = process.env[key];
if (record) appendFileSync(record, `${JSON.stringify({ pid: process.pid, args, env })}\n`);
process.on('SIGTERM', () => process.exit(0));
if (record) setInterval(() => { if (existsSync(join(dirname(record), 'crash-now'))) process.exit(3); }, 30).unref();

const server = createServer((request, response) => {
  if (request.url === '/json/version') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ Browser: 'Lightpanda/1.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://${host}:${port}/` }));
    return;
  }
  response.writeHead(404); response.end();
});
server.on('upgrade', (request, socket) => {
  const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let buffer = Buffer.alloc(0);
  const send = message => {
    const payload = Buffer.from(JSON.stringify(message));
    socket.write(Buffer.concat([payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]), payload]));
  };
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f; let offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      const mask = buffer.subarray(offset, offset + 4); offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = buffer.subarray(offset + length);
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      if (opcode === 0x8) { socket.end(); return; }
      if (opcode !== 0x1) continue;
      const message = JSON.parse(payload.toString('utf8'));
      send({ id: message.id, result: message.method === 'Target.createTarget' ? { targetId: 'target-1' } : message.method === 'Target.attachToTarget' ? { sessionId: 'session-1' } : {}, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
    }
  });
});
server.listen(port, host);
