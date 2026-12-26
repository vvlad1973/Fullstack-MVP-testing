/**
 * @module tests/test-transfer-media-registrar
 * @description Files of an imported `.tbtest` package keep a media extension only (FIX-017): the
 * package is written by somebody else, and the extension decides what a server later says the file is.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.hoisted(() => { process.env.DATABASE_URL = "postgresql://fake/test"; });

const { storageMock, storeMock } = vi.hoisted(() => ({
  storageMock: { findMediaAssetByOwnerChecksum: vi.fn(), createMediaAsset: vi.fn() },
  storeMock: { putFile: vi.fn() },
}));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/services/media/media-store", () => ({ mediaStore: storeMock }));

import { registryMediaRegistrar } from "../server/services/test-transfer/import";

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.createMediaAsset.mockResolvedValue({ id: "a1" });
  storeMock.putFile.mockResolvedValue({ storageKey: "k", checksum: "c", byteSize: 1 });
});

const entryOf = (originalName: string | null, mimeType: string | null) =>
  ({ checksum: "c", originalName, mimeType }) as unknown as Parameters<typeof registryMediaRegistrar>[0];

describe("registryMediaRegistrar", () => {
  it.each([
    ["x.html", "audio/mpeg", ".mp3"],
    ["x.html", "text/html", ".bin"],
    ["Фото.PNG", "image/png", ".png"],
    [null, "image/jpeg", ".jpg"],
  ])("stores %s (%s) as %s", async (name, mime, ext) => {
    await registryMediaRegistrar(entryOf(name, mime), Buffer.from("bytes"), "owner");
    expect(storeMock.putFile).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`\\${ext}$`)), ext);
  });
});
