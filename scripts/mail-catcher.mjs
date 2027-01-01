/**
 * A mail server on this machine that keeps every message and sends none on, for the end-to-end checks.
 * While `silent` is true it takes a message and never answers, like a server that hangs.
 */
import { createServer } from 'node:net';

export async function startMailCatcher(port) {
  const mails = [];
  const catcher = {
    url: `smtp://127.0.0.1:${port}`,
    mails,
    silent: false,
    to: (address) => mails.filter((m) => m.to === address).map((m) => m.subject),
    close: () => server.close(),
  };
  const server = createServer((socket) => {
    socket.on('error', () => {});
    let buffer = '';
    let reading = false;
    let to = '';
    socket.write('220 mail catcher\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf(reading ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (reading ? 5 : 2));
        if (reading) {
          reading = false;
          mails.push({ to, subject: text.match(/^Subject: (.*)$/m)?.[1]?.trim(), text });
          if (!catcher.silent) socket.write('250 kept\r\n');
          continue;
        }
        const verb = text.split(' ')[0].toUpperCase();
        if (verb === 'RCPT') to = text.match(/<([^>]*)>/)?.[1] ?? '';
        if (verb === 'DATA') reading = true;
        socket.write(verb === 'DATA' ? '354 go on\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return catcher;
}
