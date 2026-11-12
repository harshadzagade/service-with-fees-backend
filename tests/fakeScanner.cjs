const net = require('node:net');

// Protocol fixture only: never used by production and never identifies real malware.
async function startFakeScanner() {
  const control = { mode: 'clean', scanned: [], onScan: null, delay: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let input = Buffer.alloc(0);
    let commandSeen = false;
    const chunks = [];
    let done = false;
    socket.on('data', async (chunk) => {
      if (done) return;
      input = Buffer.concat([input, chunk]);
      if (!commandSeen) {
        if (input.length < 10) return;
        if (input.subarray(0, 10).toString() !== 'zINSTREAM\0') return socket.destroy();
        commandSeen = true;
        input = input.subarray(10);
      }
      while (input.length >= 4) {
        const length = input.readUInt32BE();
        if (input.length < length + 4) return;
        if (length === 0) {
          done = true;
          const bytes = Buffer.concat(chunks);
          control.scanned.push(bytes);
          if (control.onScan) await control.onScan(bytes);
          if (control.delay) await new Promise((resolve) => setTimeout(resolve, control.delay));
          if (control.mode === 'timeout') return;
          if (control.mode === 'disconnect') return socket.destroy();
          const reply = {
            clean: 'stream: OK\0', infected: 'stream: Test.Signature FOUND\0',
            error: 'stream: scan failed ERROR\0', malformed: 'OK\0',
            incomplete: 'stream: OK',
          }[control.mode];
          if (control.mode === 'fragmented') {
            socket.write('stream: ');
            return setTimeout(() => socket.end('OK\0'), 10);
          }
          return socket.end(reply);
        }
        chunks.push(input.subarray(4, length + 4));
        input = input.subarray(length + 4);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  control.port = server.address().port;
  control.close = async () => {
    if (!server.listening) return;
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return control;
}

module.exports = { startFakeScanner };
