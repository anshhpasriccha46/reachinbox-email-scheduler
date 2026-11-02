import type { GoogleProfile } from "../auth/googleOAuth.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/errorHandler.js";

// Finds the user for a Google login, or creates one. Matching is by Google's account id first and
// by email second, so logging in again never creates a second account.
export async function findOrCreateGoogleUser(profile: GoogleProfile) {
  const known = await prisma.user.findUnique({ where: { googleId: profile.googleId } });
  if (known) {
    return prisma.user.update({
      where: { id: known.id },
      data: { name: profile.name, avatarUrl: profile.avatarUrl },
    });
  }

  const sameEmail = await prisma.user.findUnique({ where: { email: profile.email } });
  if (sameEmail) {
    // An account already linked to a different Google login must not be taken over.
    if (sameEmail.googleId) throw new HttpError(409, "This email is linked to another Google account");
    return prisma.user.update({
      where: { id: sameEmail.id },
      data: { googleId: profile.googleId, name: profile.name, avatarUrl: profile.avatarUrl },
    });
  }

  return prisma.user.create({
    data: { googleId: profile.googleId, email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl },
  });
}
