/**
 * @module client/src/lib/media-upload-error
 *
 * What the author reads when `POST /api/media/upload` refuses a file (FIX-017).
 *
 * The library answers with a status that has a meaning: no right to upload (403), over the size
 * limit (413), a format it does not take or a file that is not what it claims to be (415). The
 * places that upload used to show «HTTP 415» or a guess about rights and size; they take the words
 * from here. Everything else — a server failure, a broken connection — has no reason to name, and
 * each place keeps its own wording for it.
 */

/** Refusals of the library that have a reason worth naming. */
const REFUSALS: Readonly<Record<number, string>> = {
  403: "Нет права загружать файлы",
  413: "Файл слишком большой",
  415: "Файл не подходит: формат не поддерживается или содержимое ему не соответствует",
};

const NOT_UPLOADED = "Не удалось загрузить файл";

/** A refusal of the media library, with the status it answered. */
export class MediaUploadError extends Error {
  /** @param status HTTP status of the answer. */
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = "MediaUploadError";
  }
}

/**
 * The words for a failed upload by the status of the answer.
 *
 * @param status HTTP status of the answer.
 * @param fallback Wording of the place for a failure without a reason.
 * @returns The text for the author, without a full stop.
 */
export function mediaUploadErrorText(status: number, fallback: string = NOT_UPLOADED): string {
  return REFUSALS[status] ?? fallback;
}

/**
 * The words for whatever an upload was rejected with.
 *
 * @param error What the upload threw: a {@link MediaUploadError} or a failure of the connection.
 * @param fallback Wording of the place for a failure without a reason.
 * @returns The text for the author; a browser's own message, which is in English, never gets there.
 */
export function uploadFailureText(error: unknown, fallback: string = NOT_UPLOADED): string {
  return error instanceof MediaUploadError ? mediaUploadErrorText(error.status, fallback) : fallback;
}
