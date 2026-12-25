export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** The same for every try of one event, so a mail system can recognise a copy. */
  messageId: string;
}

/**
 * Thrown by a mailer that is certain the message was not accepted (refused, or never handed over).
 * Only then is it safe to try again. Any other error means the outcome is unknown.
 */
export class MailRefusedError extends Error {
  override name = 'MailRefusedError';
}

export interface Mailer {
  /** False when there is no mail server: nothing is sent and the event says so. */
  readonly configured: boolean;
  send(message: MailMessage): Promise<void>;
}

export const MAILER = 'MARTRONICS_MAILER';

/** Used when no mail server is configured. */
export class NoMailer implements Mailer {
  readonly configured = false;

  async send(): Promise<void> {
    throw new MailRefusedError('No mail server is configured (SMTP_URL)');
  }
}
