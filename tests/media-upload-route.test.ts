/**
 * @module tests/media-upload-route
 * @description Upload now writes a registry row and answers with the CANONICAL address.
 * Re-uploading the same bytes by the same author returns the SAME asset instead of a
 * second row. The response keeps its old field names — the editor reads `url`.
 *
 * FIX-017: uploading takes the `media.manage` capability, checked before the file is read, and the
 * bytes decide what the file is.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import fs from "node:fs";
import path from "node:path";

const { storageMock, storeMock } = vi.hoisted(() => ({
  storageMock: {
    createMediaAsset: vi.fn(),
    findMediaAssetByOwnerChecksum: vi.fn(),
    getUser: vi.fn(),
    getUserRoles: vi.fn(),
  },
  storeMock: { putFile: vi.fn() },
}));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/services/media/media-store", () => ({ mediaStore: storeMock }));

import mediaRouter from "../server/routes/media";
import { mediaUploadSingle } from "../server/middleware/upload";

/** The first bytes of a real PNG — enough for the format to be recognised. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** Files of the upload scratch directory: nothing of a refused upload may stay there. */
const scratch = () => fs.readdirSync(path.resolve(process.cwd(), "uploads", "tmp")).sort();

/**
 * Mini app with a logged-in session. No default value on purpose: JS default
 * parameters substitute whenever the argument is `undefined`, whether passed
 * explicitly or omitted — a default here would make `makeApp(undefined)` silently
 * behave like `makeApp("author-1")` and defeat the anonymous-session test below.
 */
function makeApp(userId: string | undefined) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = userId ? { userId } : {};
    next();
  });
  app.use("/api/media", mediaRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.getUser.mockImplementation(async (id: string) => ({ id, status: "active", emailHash: "x" }));
  storageMock.getUserRoles.mockImplementation(async (id: string) => [id.replace(/-\d+$/, "")]);
  storeMock.putFile.mockResolvedValue({
    storageKey: "media/ab/cd/" + "a".repeat(64) + ".png",
    checksum: "a".repeat(64),
    byteSize: 5,
  });
});

describe("POST /api/media/upload", () => {
  it("creates a registry row and answers with the canonical address", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue(undefined);
    storageMock.createMediaAsset.mockResolvedValue({ id: "asset-1", mimeType: "image/png", byteSize: 5 });

    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("/api/media/asset-1");
    expect(res.body.id).toBe("asset-1");
    expect(res.body.originalName).toBe("pic.png");
    expect(storageMock.createMediaAsset).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "image", ownerId: "author-1", checksum: "a".repeat(64) }),
    );
  });

  it("returns the existing asset when the same author re-uploads the same bytes", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue({
      id: "asset-old", mimeType: "image/png", byteSize: 5,
    });

    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("/api/media/asset-old");
    expect(storageMock.createMediaAsset).not.toHaveBeenCalled();
  });

  it("a font of a scenario: recognised by its bytes, stored under the type they name (plan Э4, Э4-10)", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue(undefined);
    storageMock.createMediaAsset.mockResolvedValue({ id: "font-1", mimeType: "font/woff2", byteSize: 8 });

    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", Buffer.from("wOF2rest", "latin1"), { filename: "Golos-Text-Bold.woff2", contentType: "application/octet-stream" });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("/api/media/font-1");
    expect(storageMock.createMediaAsset).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "font/woff2", kind: "document" }));
  });

  it("a file named as a font but not one is refused, and nothing is stored", async () => {
    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", Buffer.from("<svg/>"), { filename: "fake.ttf", contentType: "font/ttf" });

    expect(res.status).toBe(415);
    expect(storeMock.putFile).not.toHaveBeenCalled();
    expect(storageMock.createMediaAsset).not.toHaveBeenCalled();
  });

  it("a font over 1 MB is refused", async () => {
    const big = Buffer.concat([Buffer.from("wOF2", "latin1"), Buffer.alloc(1024 * 1024)]);
    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", big, { filename: "big.woff2", contentType: "font/woff2" });

    expect(res.status).toBe(413);
    expect(storeMock.putFile).not.toHaveBeenCalled();
  });

  it("accepts a PDF as a document", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue(undefined);
    storageMock.createMediaAsset.mockResolvedValue({ id: "asset-2", mimeType: "application/pdf", byteSize: 5 });

    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", Buffer.from("%PDF-"), { filename: "memo.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(200);
    expect(storageMock.createMediaAsset).toHaveBeenCalledWith(expect.objectContaining({ kind: "document" }));
  });

  it("is closed to a learner and to a manager, and the file is not even read", async () => {
    const before = scratch();
    for (const user of ["learner-1", "manager-1"]) {
      const res = await request(makeApp(user))
        .post("/api/media/upload")
        .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });
      expect(res.status).toBe(403);
    }
    expect(storeMock.putFile).not.toHaveBeenCalled();
    expect(scratch()).toEqual(before);
  });

  it("stores the type and the extension the bytes ask for, not the claimed ones", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue(undefined);
    storageMock.createMediaAsset.mockResolvedValue({ id: "a1", mimeType: "image/png", byteSize: 12 });
    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", PNG, { filename: "pic.html", contentType: "image/jpeg" });
    expect(res.status).toBe(200);
    expect(storageMock.createMediaAsset).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "image/png" }));
    expect(storeMock.putFile).toHaveBeenCalledWith(expect.any(String), ".png");
  });

  it.each([
    ["a page sent as a picture", "x.png", "image/png"],
    ["a page sent as audio", "x.html", "audio/mpeg"],
    ["a page sent as SVG", "x.svg", "image/svg+xml"],
    // Refused by the first filter, before the bytes are looked at; used to be a 500.
    ["a page sent as itself", "x.html", "text/html"],
  ])("refuses %s with 415 and leaves nothing behind", async (_name, filename, contentType) => {
    const before = scratch();
    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", Buffer.from("<html><script>alert(1)</script></html>"), { filename, contentType });
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("unsupported_media");
    expect(storeMock.putFile).not.toHaveBeenCalled();
    expect(storageMock.createMediaAsset).not.toHaveBeenCalled();
    expect(scratch()).toEqual(before);
  });

  it("a file over the limit is a 413 with the limit named, not a 500", async () => {
    // The real limit is 200 MB; the same middleware is given a small one here.
    const app = express();
    app.post("/", mediaUploadSingle("file", 1024), (_req, res) => { res.json({ ok: true }); });
    const before = scratch();
    const res = await request(app).post("/")
      .attach("file", Buffer.concat([PNG, Buffer.alloc(4096)]), { filename: "big.png", contentType: "image/png" });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: "too_large", maxBytes: 1024 });
    await vi.waitFor(() => expect(scratch()).toEqual(before));
  });

  it("refuses an anonymous upload", async () => {
    const res = await request(makeApp(undefined))
      .post("/api/media/upload")
      .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });
    expect(res.status).toBe(401);
  });

  it("returns the winning asset when a concurrent upload got there first", async () => {
    storageMock.findMediaAssetByOwnerChecksum
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ id: "asset-race", mimeType: "image/png", byteSize: 5 });
    storageMock.createMediaAsset.mockRejectedValue(Object.assign(new Error("duplicate key"), { code: "23505" }));

    const res = await request(makeApp("author-1"))
      .post("/api/media/upload")
      .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("/api/media/asset-race");
  });
});

describe("POST /upload?purpose=feedback-asset (retired, PRD-42)", () => {
  it("больше не применяет строгую проверку — ведёт себя как обычная загрузка", async () => {
    storageMock.findMediaAssetByOwnerChecksum.mockResolvedValue(undefined);
    storageMock.createMediaAsset.mockResolvedValue({
      id: "asset-1",
      mimeType: "image/png",
      byteSize: 5,
    });
    const res = await request(makeApp("author-1"))
      .post("/api/media/upload?purpose=feedback-asset")
      .attach("file", PNG, { filename: "pic.png", contentType: "image/png" });
    // The `purpose` query param is no longer recognised: a non-PDF that used to be
    // rejected by the narrow feedback-asset rule now succeeds like any other upload.
    expect(res.status).toBe(200);
    expect(res.body.url).toBe("/api/media/asset-1");
  });
});
