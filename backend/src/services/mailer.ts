import nodemailer from "nodemailer";
import type { Email, Sender } from "../generated/prisma/client.js";

const CONNECTION_TIMEOUT_MS = 30_000;
const SOCKET_TIMEOUT_MS = 60_000;

export async function sendEmail(email: Email, sender: Sender) {
  const transport = nodemailer.createTransport({
    host: sender.smtpHost,
    port: sender.smtpPort,
    secure: sender.smtpPort === 465,
    auth: { user: sender.smtpUser, pass: sender.smtpPass },
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: CONNECTION_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  });

  const info = await transport.sendMail({
    from: `"${sender.name}" <${sender.email}>`,
    to: email.recipient,
    subject: email.subject,
    text: email.body,
    // Derived from the row, so a resend of this email would carry the same Message-ID.
    messageId: `<${email.id}@email-scheduler.local>`,
  });

  return {
    messageId: info.messageId,
    previewUrl: nodemailer.getTestMessageUrl(info) || null,
  };
}

// Retry only when the server certainly did not accept the email: it was never reached, or it
// answered with a temporary 4xx. A connection lost mid-send may have delivered, so it isn't retried.
export function isRetryableSendError(error: unknown) {
  const { command, responseCode } = error as { command?: string; responseCode?: number };
  if (responseCode !== undefined) {
    return responseCode >= 400 && responseCode < 500;
  }
  return command === "CONN";
}
