/**
 * Test-only WebSocket peer on a raw TCP socket (loopback). It completes the upgrade and then does
 * what a `ws` client cannot be made to do: ignore the server's close frame, keep the connection
 * open and keep writing. The caller destroys `socket` when the test ends.
 */
import net from 'node:net';

export interface RawPeer {
  socket: net.Socket;
  /** Bytes received after the 101 response. */
  received: () => Buffer;
  /** Resolves when the server ends or destroys the connection. */
  closed: Promise<void>;
  isClosed: () => boolean;
  sendText: (text: string) => void;
}

/** One masked client text frame (RFC 6455 §5.2), payload < 64 KiB. */
export function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

export function rawConnect(url: string): Promise<RawPeer> {
  const { port, hostname } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname);
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let done = false;
    const closed = new Promise<void>((resolveClosed) => {
      socket.once('close', () => {
        done = true;
        resolveClosed();
      });
    });
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (upgraded) return;
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buffer.subarray(0, end).toString('latin1');
      buffer = buffer.subarray(end + 4);
      if (!head.startsWith('HTTP/1.1 101')) {
        reject(new Error(`upgrade refused: ${head.split('\r\n')[0] ?? ''}`));
        return;
      }
      upgraded = true;
      resolve({
        socket,
        received: () => buffer,
        closed,
        isClosed: () => done,
        sendText: (text) => {
          if (!socket.destroyed) socket.write(clientFrame(text));
        },
      });
    });
    socket.once('error', reject);
    socket.write(
      [
        'GET /ws HTTP/1.1',
        `Host: ${hostname}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
  });
}

/** Status code of the first close frame in what a raw peer received (server frames are unmasked). */
export function closeCodeOf(bytes: Buffer): number | null {
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    const opcode = (bytes[offset] ?? 0) & 0x0f;
    let length = (bytes[offset + 1] ?? 0) & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > bytes.length) return null;
      length = bytes.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (offset + 10 > bytes.length) return null;
      length = Number(bytes.readBigUInt64BE(offset + 2));
      header = 10;
    }
    if (offset + header + length > bytes.length) return null;
    if (opcode === 0x8) return length >= 2 ? bytes.readUInt16BE(offset + header) : 1005;
    offset += header + length;
  }
  return null;
}

export async function until(condition: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
