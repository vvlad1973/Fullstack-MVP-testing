/**
 * @module tests/health-route
 *
 * FIX-021: the health check says whether the database answers and nothing else — the route has
 * no sign-in, and the container probe reads only the status code.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { checkDatabaseHealth } = vi.hoisted(() => ({ checkDatabaseHealth: vi.fn() }));
vi.mock("../server/db", () => ({ checkDatabaseHealth }));

import { reportHealth } from "../server/health";

const app = express().get("/api/health", reportHealth);

beforeEach(() => vi.clearAllMocks());

describe("GET /api/health", () => {
  it("answers 200 while the database answers, without details", async () => {
    checkDatabaseHealth.mockResolvedValue(true);
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "healthy" });
  });

  it("answers 503 when the database does not, without details", async () => {
    checkDatabaseHealth.mockResolvedValue(false);
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "unhealthy" });
  });
});
