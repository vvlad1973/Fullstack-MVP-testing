/**
 * @module client/src/lib/__tests__/media-upload-error.test
 *
 * What the author reads when the media library refuses a file (FIX-017): the reason, not «HTTP 415».
 */
import { describe, expect, it } from "vitest";
import { MediaUploadError, mediaUploadErrorText, uploadFailureText } from "../media-upload-error";

describe("mediaUploadErrorText", () => {
  it.each([
    [403, "Нет права загружать файлы"],
    [413, "Файл слишком большой"],
    [415, "Файл не подходит: формат не поддерживается или содержимое ему не соответствует"],
    [500, "Не удалось загрузить файл"],
    [400, "Не удалось загрузить файл"],
  ])("status %i", (status, text) => {
    expect(mediaUploadErrorText(status)).toBe(text);
  });

  it("keeps the wording of the place for a failure without a reason", () => {
    expect(mediaUploadErrorText(500, "Не удалось загрузить изображение")).toBe("Не удалось загрузить изображение");
    expect(mediaUploadErrorText(413, "Не удалось загрузить изображение")).toBe("Файл слишком большой");
  });
});

describe("uploadFailureText", () => {
  it("explains a refusal of the library", () => {
    expect(uploadFailureText(new MediaUploadError(415), "Не вышло")).toMatch(/^Файл не подходит/);
  });

  it("says the wording of the place for anything else: a browser's own message is in English", () => {
    expect(uploadFailureText(new MediaUploadError(502), "Не вышло")).toBe("Не вышло");
    expect(uploadFailureText(new TypeError("Failed to fetch"), "Не вышло")).toBe("Не вышло");
    expect(uploadFailureText(undefined, "Не вышло")).toBe("Не вышло");
  });
});
