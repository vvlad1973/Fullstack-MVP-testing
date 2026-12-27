/**
 * @module tests/media-delivery-route
 * @description Delivery replaces the public static mount. Four behaviours carry the
 * design: the permission rule decides, a byte range is honoured (audio/video seeking),
 * a matching ETag answers 304, and the cache is private so a shared proxy cannot hand one
 * learner's file to another.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { Readable } from "node:stream";

const { storageMock, storeMock, accessMock } = vi.hoisted(() => ({
  storageMock: { getMediaAsset: vi.fn(), getUser: vi.fn() },
  storeMock: { openRead: vi.fn(), stat: vi.fn() },
  accessMock: { canDeliverAsset: vi.fn() },
}));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/services/media/media-store", () => ({ mediaStore: storeMock }));
vi.mock("../server/services/media/asset-access", () => ({
  canDeliverAsset: accessMock.canDeliverAsset,
  clearAssetAccessCache: vi.fn(),
}));
// Only the capability gate is stubbed: the session guard of the delivery routes stays real.
vi.mock("../server/middleware/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server/middleware/auth")>()),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../server/services/access", () => ({
  getEffectiveRoles: vi.fn().mockResolvedValue(["learner"]),
}));

import mediaRouter from "../server/routes/media";
import { ACTIVE_MEDIA_CSP } from "../server/services/media/media-type";

const ASSET = {
  id: "a1", checksum: "c".repeat(64), storageKey: "media/aa/bb/x.png",
  mimeType: "image/png", byteSize: 10, kind: "image", originalName: "pic.png",
  ownerId: "author-1", visibility: "shared",
};

function makeApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: "learner-1" };
    next();
  });
  app.use("/api/media", mediaRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.getMediaAsset.mockResolvedValue(ASSET);
  storageMock.getUser.mockResolvedValue({ id: "learner-1", status: "active" });
  storeMock.stat.mockResolvedValue({ byteSize: 10 });
  // Mirrors the real fs-backed store: a ranged read yields ONLY that slice (fs.createReadStream
  // with {start, end}), never the full object — otherwise the route's Content-Length (computed
  // from the range) would lie about the piped byte count and corrupt the response framing.
  storeMock.openRead.mockImplementation(async (_key: string, range?: { start: number; end: number }) => {
    const full = Buffer.from("0123456789");
    return Readable.from([range ? full.subarray(range.start, range.end + 1) : full]);
  });
  accessMock.canDeliverAsset.mockResolvedValue(true);
});

describe("GET /api/media/:id", () => {
  it("delivers the file with a private cache and an ETag", async () => {
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/png");
    expect(res.headers["cache-control"]).toContain("private");
    expect(res.headers["etag"]).toBe(`"${"c".repeat(64)}"`);
    // Without this a shared machine serves the previous learner's file from cache:
    // `private` still allows one per-profile cache, and logging out does not clear it.
    expect(res.headers["vary"]).toBe("Cookie");
  });

  it("refuses when the rule says no", async () => {
    accessMock.canDeliverAsset.mockResolvedValue(false);
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.status).toBe(403);
  });

  it("answers 404 for an unknown id", async () => {
    storageMock.getMediaAsset.mockResolvedValue(undefined);
    const res = await request(makeApp()).get("/api/media/nope");
    expect(res.status).toBe(404);
  });

  it.each([
    ["blocked", { status: "inactive" }, "account_blocked"],
    ["expired", { status: "active", expiresAt: new Date("2020-01-01") }, "account_expired"],
  ])("refuses a session whose account is %s, without asking the permission rule", async (_name, account, code) => {
    storageMock.getUser.mockResolvedValue({ id: "learner-1", ...account });
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(code);
    expect(accessMock.canDeliverAsset).not.toHaveBeenCalled();
  });

  it("reads the account once per file", async () => {
    await request(makeApp()).get("/api/media/a1");
    expect(storageMock.getUser).toHaveBeenCalledTimes(1);
  });

  it("refuses an anonymous request", async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { session: Record<string, unknown> }).session = {};
      next();
    });
    app.use("/api/media", mediaRouter);
    const res = await request(app).get("/api/media/a1");
    expect(res.status).toBe(401);
  });

  it("answers 304 when the ETag matches", async () => {
    const res = await request(makeApp()).get("/api/media/a1").set("If-None-Match", `"${"c".repeat(64)}"`);
    expect(res.status).toBe(304);
  });

  it("honours a byte range", async () => {
    const res = await request(makeApp()).get("/api/media/a1").set("Range", "bytes=2-4");
    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe("bytes 2-4/10");
    expect(storeMock.openRead).toHaveBeenCalledWith("media/aa/bb/x.png", { start: 2, end: 4 });
  });

  it("answers 416 when the requested range starts past the end", async () => {
    const res = await request(makeApp()).get("/api/media/a1").set("Range", "bytes=999999-");
    expect(res.status).toBe(416);
    expect(res.headers["content-range"]).toBe("bytes */10");
  });
});

// FIX-017: the file is opened on our own domain with the reader's session, so the answer itself
// has to keep it from being run — whatever is stored, and however it got there.
describe("GET /api/media/:id — a stored file never runs as a page", () => {
  const svg = { ...ASSET, mimeType: "image/svg+xml", originalName: "pic.svg" };

  it.each([
    [200, {}],
    [206, { Range: "bytes=2-4" }],
    [304, { "If-None-Match": `"${"c".repeat(64)}"` }],
    [416, { Range: "bytes=999999-" }],
  ])("%i carries nosniff, and the script ban of an SVG", async (status, headers) => {
    storageMock.getMediaAsset.mockResolvedValue(svg);
    const res = await request(makeApp()).get("/api/media/a1").set(headers as Record<string, string>);
    expect(res.status).toBe(status);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe(ACTIVE_MEDIA_CSP);
  });

  it("an SVG stays a picture: same type, shown in place", async () => {
    storageMock.getMediaAsset.mockResolvedValue(svg);
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.headers["content-type"]).toContain("image/svg+xml");
    expect(res.headers["content-disposition"]).toMatch(/^inline/);
  });

  it("an ordinary picture gets no policy, only nosniff", async () => {
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBeUndefined();
    expect(res.headers["content-disposition"]).toMatch(/^inline/);
  });

  it("a page that came with an imported test is only ever a download", async () => {
    storageMock.getMediaAsset.mockResolvedValue({ ...ASSET, mimeType: "text/html", originalName: "x.html" });
    const res = await request(makeApp()).get("/api/media/a1");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(res.headers["content-disposition"]).toBe("attachment; filename*=UTF-8''x.html");
    expect(res.headers["content-security-policy"]).toBe(ACTIVE_MEDIA_CSP);
  });
});
