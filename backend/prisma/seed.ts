import nodemailer from "nodemailer";
import { prisma } from "../src/lib/prisma.js";

const SENDER_COUNT = 3;

// Ethereal hands out throwaway SMTP accounts through its API, so senders need no manual signup.
// Users are not seeded: they are created on their first Google login.
async function seedSenders() {
  // Nodemailer otherwise returns the same cached account on every call.
  process.env.ETHEREAL_CACHE = "no";

  const existing = await prisma.sender.count();

  for (let i = existing; i < SENDER_COUNT; i++) {
    const account = await nodemailer.createTestAccount();
    await prisma.sender.create({
      data: {
        name: `Sender ${i + 1}`,
        email: account.user,
        smtpHost: account.smtp.host,
        smtpPort: account.smtp.port,
        smtpUser: account.user,
        smtpPass: account.pass,
      },
    });
    console.log(`Created Ethereal sender ${account.user}`);
  }
}

await seedSenders();
console.log(`Seed complete: ${await prisma.sender.count()} senders`);
await prisma.$disconnect();
