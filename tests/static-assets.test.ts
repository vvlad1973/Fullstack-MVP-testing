/**
 * @module tests/static-assets.test
 *
 * FIX-031: a file of the previous build answers 404. With the page of the application in its place the
 * browser got HTML with code 200 instead of a script, and the failure could not be recognised.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serveStatic } from "../server/static";

let dist: string;
const app = express();

beforeAll(() => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), "tb-static-"));
  fs.mkdirSync(path.join(dist, "assets"));
  fs.writeFileSync(path.join(dist, "index.html"), "<title>app</title>");
  fs.writeFileSync(path.join(dist, "assets", "page-1.js"), "export {}");
  serveStatic(app, dist);
});
afterAll(() => fs.rmSync(dist, { recursive: true, force: true }));

it("answers 404 to a missing file of the build and does not let it be remembered", async () => {
  const res = await request(app).get("/assets/page-0.js");
  expect(res.status).toBe(404);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.text).not.toContain("<title>");
});

it("still serves the files of the build and the application on its own addresses", async () => {
  const file = await request(app).get("/assets/page-1.js");
  expect(file.status).toBe(200);
  expect(file.headers["cache-control"]).toContain("immutable");
  const page = await request(app).get("/author/tests");
  expect(page.status).toBe(200);
  expect(page.text).toContain("<title>app</title>");
});
