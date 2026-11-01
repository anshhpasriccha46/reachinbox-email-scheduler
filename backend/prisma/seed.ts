import nodemailer from "nodemailer";
import { prisma } from "../src/lib/prisma.js";

const SENDER_COUNT = 3;

// Stands in for a logged-in user until Google login is built in Phase 6.
async function seedDevUser() {
  await prisma.user.upsert({
    where: { email: "dev@example.com" },
    update: {},
    create: { email: "dev@example.com", name: "Dev User" },
  });
}

// Ethereal hands out throwaway SMTP accounts through its API, so senders need no manual signup.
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

await seedDevUser();
await seedSenders();
console.log(`Seed complete: ${await prisma.sender.count()} senders`);
await prisma.$disconnect();
