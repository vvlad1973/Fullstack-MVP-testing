/**
 * @module server/error-response
 *
 * The last handler of the application: what the browser gets when a route threw.
 *
 * An unexpected failure is answered without the text of the exception — it names tables, files and
 * queries — but with the number of the request, by which the full record is found in the log.
 */
import type { NextFunction, Request, Response } from "express";
import { logger, requestContext } from "./logger";

/**
 * Express error handler; mounted after every route.
 *
 * An error that carries its own 4xx status (a body that is too large, broken JSON) is addressed to
 * the caller and keeps its message.
 */
export function respondWithError(
  err: { status?: number; statusCode?: number; message?: string; stack?: string },
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const status = err.status || err.statusCode || 500;
  const message = err.message || "Internal Server Error";
  const requestId = requestContext.getStore()?.reqId;

  logger.error(`${req.method} ${req.path} → ${status}: ${err.stack || message}`, "express");

  if (res.headersSent) return;
  if (status < 500) res.status(status).json({ message });
  else res.status(status).json({ error: "Internal Server Error", requestId });
}
