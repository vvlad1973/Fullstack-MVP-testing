/**
 * @module server/health
 *
 * The answer to «is this instance alive». The route has no sign-in, so it says only whether the
 * database answers: pool sizes and connection states stay in the log.
 */
import type { Request, Response } from "express";
import { checkDatabaseHealth } from "./db";

/** `GET /api/health`: 200 while the database answers, 503 otherwise. */
export async function reportHealth(_req: Request, res: Response): Promise<void> {
  const healthy = await checkDatabaseHealth();
  res.status(healthy ? 200 : 503).json({ status: healthy ? "healthy" : "unhealthy" });
}
