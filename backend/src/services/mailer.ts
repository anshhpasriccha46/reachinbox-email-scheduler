import nodemailer from "nodemailer";
import type { Email, Sender } from "../generated/prisma/client.js";

export async function sendEmail(email: Email, sender: Sender) {
  const transport = nodemailer.createTransport({
    host: sender.smtpHost,
    port: sender.smtpPort,
    secure: sender.smtpPort === 465,
    auth: { user: sender.smtpUser, pass: sender.smtpPass },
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
