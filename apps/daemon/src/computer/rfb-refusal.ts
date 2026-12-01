import type { Socket } from 'node:net';

const SERVER_VERSION = 'RFB 003.008\n';
const CLIENT_VERSION_BYTES = SERVER_VERSION.length;
const HANDSHAKE_PATIENCE_MS = 5_000;

export function refuseWithReason(socket: Socket, reason: string): void {
  const message = Buffer.from(reason, 'utf8');
  const failure = Buffer.alloc(5 + message.length);
  failure.writeUInt8(0, 0);
  failure.writeUInt32BE(message.length, 1);
  message.copy(failure, 5);
  let received = 0;
  const finish = () => {
    clearTimeout(timer);
    socket.end(failure);
  };
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_PATIENCE_MS);
  socket.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received >= CLIENT_VERSION_BYTES) {
      socket.removeAllListeners('data');
      finish();
    }
  });
  socket.once('close', () => clearTimeout(timer));
  socket.write(SERVER_VERSION);
}
