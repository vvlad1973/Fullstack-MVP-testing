/**
 * @module tests/error-response
 *
 * What leaves the server when a route throws: no text of the exception, only the number of the
 * request; the log keeps everything under the same number.
 */
import { describe, it, expect } from "vitest";
import request from "supertest";
import express from "express";
import { respondWithError } from "../server/error-response";
import { getRecentLogs, requestContext } from "../server/logger";

function appThrowing(error: unknown) {
  const app = express();
  app.use((_req, _res, next) => requestContext.run({ reqId: "req-0042" }, next));
  app.get("/api/thing", () => { throw error; });
  app.use(respondWithError);
  return app;
}

describe("respondWithError", () => {
  it("hides an unexpected failure and names the request", async () => {
    const res = await request(appThrowing(new Error('relation "secret_table" does not exist'))).get("/api/thing");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal Server Error", requestId: "req-0042" });

    const [entry] = getRecentLogs({ search: "secret_table" }).entries;
    expect(entry.reqId).toBe("req-0042");
    expect(entry.message).toContain("GET /api/thing");
  });

  it("does not trust a status above 500 to carry a public message", async () => {
    const res = await request(appThrowing(Object.assign(new Error("pg down"), { status: 503 }))).get("/api/thing");
    expect(res.status).toBe(503);
    expect(res.text).not.toContain("pg down");
  });

  it("leaves a refusal addressed to the caller as it was", async () => {
    const res = await request(appThrowing(Object.assign(new Error("request entity too large"), { status: 413 }))).get("/api/thing");
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ message: "request entity too large" });
  });
});
