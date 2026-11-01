import { Router } from "express";
import { z } from "zod";
import { createCampaign } from "../services/campaignService.js";

const MAX_RECIPIENTS = 10_000;
const PAST_START_GRACE_MS = 60_000;

const createCampaignSchema = z.object({
  subject: z.string().trim().min(1).max(998),
  body: z.string().min(1),
  recipients: z.array(z.string().trim().toLowerCase().pipe(z.email())).min(1).max(MAX_RECIPIENTS),
  startAt: z.coerce
    .date()
    .refine((date) => date.getTime() >= Date.now() - PAST_START_GRACE_MS, "startAt is in the past"),
  delayMs: z.number().int().nonnegative(),
  hourlyLimit: z.number().int().positive(),
});

export const campaignsRouter = Router();

campaignsRouter.post("/", async (req, res) => {
  const input = createCampaignSchema.parse(req.body);
  const result = await createCampaign(res.locals.userId, input);
  res.status(201).json(result);
});
