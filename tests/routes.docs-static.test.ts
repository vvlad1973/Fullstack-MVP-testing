/**
 * @module tests/routes.docs-static
 *
 * The repository documents are not a public folder: `/docs` serves nothing. The guides are given
 * out by `/api/docs/:doc`, which asks for a right.
 */
import { createServer } from "node:http";
import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("../server/routes/index", () => ({ routerConfig: [] }));
vi.mock("../server/routes/media", () => ({ legacyUploadsAlias: express.Router() }));

import { registerRoutes } from "../server/routes";

describe("/docs", () => {
  it.each(["/docs/BACKLOG.md", "/docs/dist/test-authoring-guide.pdf", "/docs/"])("%s is not a file", async (path) => {
    const app = express();
    await registerRoutes(createServer(app), app, "test-secret");
    expect((await request(app).get(path)).status).toBe(404);
  });
});
