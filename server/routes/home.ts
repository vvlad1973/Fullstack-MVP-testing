/**
 * @module server/routes/home
 *
 * PRD-25 FR-14: `GET /api/home` — the single request that backs the home page.
 * The route is deliberately thin: authenticate, resolve the effective roles,
 * delegate to the aggregator. The guard is `requireAuth` rather than a capability,
 * because the page belongs to EVERY authenticated user and it is the composition
 * of sections that is gated (see `services/home/index`).
 */
import { Router, type Request, type Response } from "express";
import { logger } from "../logger";
import { requireAuth } from "../middleware/auth";
import { getEffectiveRoles } from "../services/access";
import { buildHome } from "../services/home/index";

const router = Router();

// GET /api/home — all sections the current user is allowed to see.
router.get("/", requireAuth, async (req: Request, res: Response) => {
  try {
    // The user RECORD, not the id: the superadmin role is derived from the email
    // hash at runtime and never stored in `user_roles`.
    const user = req.currentUser!;
    res.json(await buildHome(user.id, await getEffectiveRoles(user)));
  } catch (error) {
    logger.error("Get home error: " + (error as Error).message);
    res.status(500).json({ error: "Не удалось собрать домашнюю страницу" });
  }
});

export default router;
