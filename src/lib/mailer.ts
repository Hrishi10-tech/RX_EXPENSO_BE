/**
 * Outgoing email: one-time sign-in codes (M01·a, W01), the app link (W10) and the finance daily digest (FR-NOT-05).
 * Configure RESEND_API_KEY (sends over HTTPS, so it works where a host blocks SMTP ports, as Railway's trial does) or
 * SMTP_URL (for example smtps://user:pass@smtp.example.com:465). Without either, messages go to the server log,
 * which is what development and tests want.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config.js';
import { log } from './logger.js';

let transport: Transporter | null | undefined;
function getTransport() {
  if (transport === undefined) transport = config.SMTP_URL ? nodemailer.createTransport(config.SMTP_URL) : null;
  return transport;
}

export interface Mail { to: string; subject: string; text: string; html?: string }
export const outbox: Mail[] = []; // the last messages, for tests and the dev log

export async function sendMail(m: Mail): Promise<{ delivered: boolean }> {
  outbox.push(m);
  if (outbox.length > 50) outbox.shift();
  if (config.RESEND_API_KEY) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: config.MAIL_FROM, to: [m.to], subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) }),
      });
      if (!r.ok) throw new Error(`Resend answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return { delivered: true };
    } catch (e) {
      log.error({ err: e, to: m.to, subject: m.subject }, 'email failed');
      return { delivered: false };
    }
  }
  const t = getTransport();
  if (!t) {
    log.info({ to: m.to, subject: m.subject }, 'email (SMTP not configured; logged only)');
    return { delivered: false };
  }
  try {
    await t.sendMail({ from: config.MAIL_FROM, ...m });
    return { delivered: true };
  } catch (e) {
    log.error({ err: e, to: m.to, subject: m.subject }, 'email failed');
    return { delivered: false };
  }
}

export const webUrl = () => (config.WEB_URL ?? config.WEB_ORIGIN.split(',')[0].trim()).replace(/\/$/, '');
