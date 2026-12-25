import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MailRefusedError } from './mailer.js';
import { SmtpMailer } from './smtp-mailer.js';

/** What the server does instead of the ordinary answer at one point of the conversation. */
type Script = Partial<
  Record<'GREETING' | 'EHLO' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'CONTENT', string>
>;
const HANG_UP = 'hang up';
const SILENCE = 'silence';

const servers: { server: Server; sockets: Set<Socket> }[] = [];
afterEach(() => {
  for (const { server, sockets } of servers.splice(0)) {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

/** A small mail server on this machine that keeps what it accepts. */
async function mailServer(script: Script = {}, host = '127.0.0.1') {
  const accepted: { from: string; to: string[]; content: string }[] = [];
  const heard: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    let reading = false;
    let from = '';
    let to: string[] = [];
    const answer = (at: keyof Script, usual: string) => {
      const text = script[at] ?? usual;
      if (text === HANG_UP) return socket.destroy();
      if (text !== SILENCE) socket.write(`${text}\r\n`);
    };
    answer('GREETING', '220 test');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = reading ? buffer.indexOf('\r\n.\r\n') : buffer.indexOf('\r\n');
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (reading ? 5 : 2));
        if (reading) {
          reading = false;
          if (!script.CONTENT) accepted.push({ from, to, content: text });
          answer('CONTENT', '250 accepted');
          continue;
        }
        heard.push(text);
        const verb = text.split(' ')[0]!.toUpperCase();
        if (verb === 'EHLO') answer('EHLO', '250-test\r\n250 AUTH PLAIN');
        else if (verb === 'AUTH') answer('AUTH', '235 welcome');
        else if (verb === 'MAIL') {
          from = text;
          to = [];
          answer('MAIL', '250 ok');
        } else if (verb === 'RCPT') {
          to.push(text);
          answer('RCPT', '250 ok');
        } else if (verb === 'DATA') {
          reading = !script.DATA;
          answer('DATA', '354 go on');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write(verb === 'STARTTLS' ? '454 no encryption here\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  servers.push({ server, sockets });
  return { accepted, heard, port: (server.address() as AddressInfo).port };
}

const message = {
  to: 'cora@example.test',
  subject: 'Order MT-1000 received',
  text: 'Hello Cora,\n\n2 x Café phone: ETB 241.00\n.\nThe line above is a single dot.',
  messageId: '<order-event-7@shop.example.test>',
};
const mailer = (port: number, login = '') =>
  new SmtpMailer(`smtp://${login}127.0.0.1:${port}`, 'Martronics <shop@example.test>', {
    connectMs: 300,
    silenceMs: 300,
    totalMs: 2_000,
  });
const failure = async (promise: Promise<void>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: Error) => error,
  );

describe('sending through a mail server', () => {
  it('hands over one message, from the shop, to the customer alone', async () => {
    const server = await mailServer();
    await mailer(server.port).send(message);
    expect(server.accepted).toHaveLength(1);
    const [mail] = server.accepted;
    expect(mail!.from).toContain('<shop@example.test>');
    expect(mail!.to).toHaveLength(1);
    expect(mail!.to[0]).toContain('<cora@example.test>');
    expect(mail!.content).toContain('From: Martronics <shop@example.test>');
    expect(mail!.content).toContain('Subject: Order MT-1000 received');
    expect(mail!.content).toContain('Message-ID: <order-event-7@shop.example.test>');
    expect(mail!.content).toContain('Auto-Submitted: auto-generated');
    // The text arrives whole: long lines are folded, and a line with one dot does not end the message.
    const text = mail!.content.replace(/=\r\n/g, '');
    expect(text).toContain('2 x Caf=C3=A9 phone: ETB 241.00');
    expect(text).toContain('The line above is a single dot.');
    expect(server.heard.some((line) => line.startsWith('AUTH'))).toBe(false);
  });

  it('signs in when the address has a user', async () => {
    const server = await mailServer();
    await mailer(server.port, 'shop:not-a-real-password@').send(message);
    expect(server.heard.some((line) => line.startsWith('AUTH PLAIN'))).toBe(true);
    expect(server.accepted).toHaveLength(1);
  });

  // Linux answers on all of 127.0.0.0/8, which gives an address that is not "this machine" by name.
  it.runIf(process.platform === 'linux')(
    'does not say the password to another machine without encryption',
    async () => {
      const server = await mailServer({}, '127.0.0.2');
      const remote = new SmtpMailer(
        `smtp://shop:not-a-real-password@127.0.0.2:${server.port}`,
        'shop@example.test',
      );
      expect(await failure(remote.send(message))).toBeInstanceOf(MailRefusedError);
      expect(server.heard.some((line) => line.startsWith('AUTH'))).toBe(false);
    },
  );
});

describe('a failure is certain, so the event can be tried again,', () => {
  it('when nobody listens', async () => {
    const { port } = await mailServer();
    servers.at(-1)!.server.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await failure(mailer(port).send(message))).toBeInstanceOf(MailRefusedError);
  });

  it.each<[string, Script]>([
    ['the server is too busy at the greeting', { GREETING: '421 too busy' }],
    ['the server never greets', { GREETING: SILENCE }],
    ['the server hangs up at the greeting', { GREETING: HANG_UP }],
    ['the sender is refused', { MAIL: '550 not you' }],
    ['the customer’s address is refused', { RCPT: '550 no such user' }],
    ['the message is refused before it is sent', { DATA: '451 not now' }],
    ['the message is refused after it was sent', { CONTENT: '554 looks like spam' }],
  ])('when %s', async (_when, script) => {
    const server = await mailServer(script);
    const error = await failure(mailer(server.port).send(message));
    expect(error).toBeInstanceOf(MailRefusedError);
    expect(error.message).not.toBe('');
  });

  it('when the sign-in is refused', async () => {
    const server = await mailServer({ AUTH: '535 wrong password' });
    const error = await failure(mailer(server.port, 'shop:not-a-real-password@').send(message));
    expect(error).toBeInstanceOf(MailRefusedError);
    expect(error.message).not.toContain('not-a-real-password');
  });
});

describe('a failure is unclear, so nobody tries again by themselves,', () => {
  it.each<[string, Script]>([
    ['hangs up', { CONTENT: HANG_UP }],
    ['says nothing', { CONTENT: SILENCE }],
  ])('when the server has the message and %s', async (_when, script) => {
    const server = await mailServer(script);
    const error = await failure(mailer(server.port).send(message));
    expect(error).not.toBeInstanceOf(MailRefusedError);
  });
});
