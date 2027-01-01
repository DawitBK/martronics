import MailComposer from 'nodemailer/lib/mail-composer';
import { parseConnectionUrl } from 'nodemailer/lib/shared';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { MailRefusedError, type Mailer, type MailMessage } from './mailer.js';

export interface SmtpTimeouts {
  /** To reach the server and hear its greeting. */
  connectMs: number;
  /** Without a word from the server. */
  silenceMs: number;
  /** For the whole e-mail; far below the time an event stays claimed (OutboxDispatcher). */
  totalMs: number;
}

const TIMEOUTS: SmtpTimeouts = { connectMs: 10_000, silenceMs: 30_000, totalMs: 120_000 };
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Sends through an SMTP server, one connection for each e-mail.
 *
 * It drives the connection itself, because the outbox has to know whether a failure is certain: until
 * the message is offered nothing can have gone out, and after that only an answer of the server settles it.
 */
export class SmtpMailer implements Mailer {
  readonly configured = true;
  private readonly server: ReturnType<typeof parseConnectionUrl>;

  constructor(
    url: string,
    private readonly from: string,
    private readonly timeouts: SmtpTimeouts = TIMEOUTS,
  ) {
    this.server = parseConnectionUrl(url);
  }

  async send(message: MailMessage): Promise<void> {
    const mail = new MailComposer({
      from: this.from,
      to: { name: '', address: message.to },
      subject: message.subject,
      text: message.text,
      messageId: message.messageId,
      // Keeps out-of-office replies away from the shop's address.
      headers: { 'Auto-Submitted': 'auto-generated' },
    }).compile();
    const { from, to } = mail.getEnvelope();
    const content = await mail.build();

    const { auth, ...server } = this.server;
    const connection = new SMTPConnection({
      ...server,
      // A password only travels encrypted, except to this same machine.
      ...(auth && !server.secure && !LOOPBACK.has(server.host ?? '') ? { requireTLS: true } : {}),
      connectionTimeout: this.timeouts.connectMs,
      greetingTimeout: this.timeouts.connectMs,
      dnsTimeout: this.timeouts.connectMs,
      socketTimeout: this.timeouts.silenceMs,
    });
    let offered = false;
    let limit: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        limit = setTimeout(
          () => reject(new Error('The mail server took too long')),
          this.timeouts.totalMs,
        );
        // Stays on until the end: a broken connection can report more than once.
        connection.on('error', reject);
        connection.once('end', () => reject(new Error('The mail server closed the connection')));
        const offer = () => {
          offered = true;
          connection.send({ from, to }, content, (error) => (error ? reject(error) : resolve()));
        };
        connection.connect((error) => {
          if (error) return reject(error);
          if (!auth) return offer();
          connection.login(auth, (refused) => (refused ? reject(refused) : offer()));
        });
      });
    } catch (error) {
      const { message: reason, responseCode } = error as Error & { responseCode?: number };
      if (!offered || (responseCode !== undefined && responseCode >= 400)) {
        throw new MailRefusedError(reason);
      }
      throw error;
    } finally {
      clearTimeout(limit);
      connection.close();
    }
  }
}
