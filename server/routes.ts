import express, { type Express } from "express";
import { type Server } from "http";
import session from "express-session";
import MemoryStore from "memorystore";
import path from "node:path";

import { routerConfig } from "./routes/index";
import { config } from "./config";
import { magicScopeGuard } from "./middleware/magic-scope";
import { legacyUploadsAlias } from "./routes/media";
import { requestContext } from "./logger";

const MemStore = MemoryStore(session);

/**
 * Install the session, the magic-link guard, the static areas and every API router.
 *
 * @param httpServer Server the application is attached to; returned as it is.
 * @param app Express application being assembled.
 * @param sessionSecret Secret the session cookies are signed with, already checked by
 *   `resolveSessionSecret` — there is no fallback here on purpose.
 */
export async function registerRoutes(
  httpServer: Server,
  app: Express,
  sessionSecret: string,
): Promise<Server> {
  // CORS для телеметрии SCORM
  app.use("/api/scorm-telemetry", (req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  // Session middleware
  app.use(
    session({
      store: new MemStore({ checkPeriod: 86400000 }),
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: config.server.cookieSecure,
        httpOnly: true,
        sameSite: "lax" as const,
        maxAge: 24 * 60 * 60 * 1000,
      },
    })
  );

  // The request context is opened before the session exists, so the user is
  // known only from here on: attach it now, or no log line of the request names
  // who sent it.
  app.use((req, _res, next) => {
    const ctx = requestContext.getStore();
    if (ctx && req.session?.userId) ctx.userId = req.session.userId;
    next();
  });

  // A magic-link session is access to ONE test: everything under /api that the
  // rule table does not name is refused here, before any router sees it.
  app.use(magicScopeGuard);

  // Медиатека: раздача идёт маршрутом с проверкой прав, публичной статики больше нет.
  // Адреса, сохранённые до реестра, обслуживает совместимостный алиас.
  app.use("/uploads", legacyUploadsAlias);
  app.use("/docs", express.static(path.resolve(process.cwd(), "docs")));

  // ========== Модульные роуты ==========
  for (const { path, router } of routerConfig) {
    app.use(path, router);
  }

  return httpServer;
}