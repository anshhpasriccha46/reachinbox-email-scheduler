// One-off handover: moves everything owned by the temporary dev user (used before Google login
// existed) to a real account, then deletes the dev user.
// Log in with Google once first, then run: npm run db:claim-dev-data -- you@gmail.com
import { prisma } from "../lib/prisma.js";
import { ensureSearchIndex, indexUserEmails } from "../services/searchIndex.js";

const DEV_EMAIL = "dev@example.com";

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) {
    console.error("Usage: npm run db:claim-dev-data -- you@gmail.com");
    return 1;
  }

  const target = await prisma.user.findUnique({ where: { email } });
  if (!target?.googleId) {
    console.error(`No Google account found for ${email}. Log in with Google once, then run this again.`);
    return 1;
  }
  const dev = await prisma.user.findUnique({ where: { email: DEV_EMAIL } });
  if (!dev) {
    console.log("Nothing to hand over: the dev user no longer exists.");
    return 0;
  }

  const moved = await prisma.$transaction(async (tx) => {
    const campaigns = await tx.campaign.updateMany({ where: { userId: dev.id }, data: { userId: target.id } });
    const emails = await tx.email.updateMany({ where: { userId: dev.id }, data: { userId: target.id } });
    await tx.slackConnection.deleteMany({ where: { userId: dev.id } });
    await tx.user.delete({ where: { id: dev.id } });
    return { campaigns: campaigns.count, emails: emails.count };
  });
  console.log(`Moved ${moved.campaigns} campaigns and ${moved.emails} emails to ${email}, and removed the dev user.`);

  try {
    await ensureSearchIndex();
    console.log(`Search updated for ${await indexUserEmails(target.id)} emails.`);
  } catch (error) {
    console.warn(`Search not updated (${error instanceof Error ? error.message : error}). Run npm run es:reindex later.`);
  }
  return 0;
}

const code = await main();
await prisma.$disconnect();
process.exit(code);
