/**
 * @module server/services/media/media-mime
 *
 * The ONE table of file extensions by media type. It lived in two copies — the SCORM packer's
 * and the SCORM resolver's — differing only in the leading dot, which is precisely the kind of
 * duplication that ends with a package naming the same file two ways.
 *
 * It also decides which extension a stored file may keep ({@link safeMediaExtension}).
 *
 * Pure module: no database, no filesystem.
 */
import path from "node:path";

/** Extension WITHOUT the leading dot, by bare media type. */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",

  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",

  "video/mp4": "mp4",
  "video/webm": "webm",

  "application/pdf": "pdf",
};

/**
 * The file extension a media type asks for, WITHOUT the leading dot, or `null` when the type
 * is unknown. Parameters and case are ignored, so `image/PNG; charset=binary` still answers.
 *
 * @param mimeType - A media type as stored on the asset or read off a `data:` URL.
 */
export function extensionForMime(mimeType: string | null | undefined): string | null {
  const key = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  return EXT_BY_MIME[key] ?? null;
}

/**
 * Extensions a media file may carry into the store and into a package. A closed list on purpose:
 * whoever serves the file next — an LMS, our own package route — picks the media type by the
 * extension, so `.html` left on an "audio" file turns it into a page (FIX-017).
 */
const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  "png", "jpg", "jpeg", "jfif", "gif", "webp", "svg", "avif", "bmp", "ico",
  "mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac", "weba", "wma", "aif", "aiff",
  "mp4", "m4v", "webm", "ogv", "mov", "avi", "mkv", "mpg", "mpeg", "wmv", "3gp",
  "pdf",
  "woff2", "woff", "ttf", "otf",
]);

/**
 * The extension to store a media file under, WITH the leading dot.
 *
 * The name wins when its extension is a media one, so files keep the names authors gave them;
 * otherwise the media type names it, and an unknown type gets the neutral `.bin`.
 *
 * @param originalName File name as uploaded; `null` when unknown.
 * @param mimeType Media type of the file; `null` when unknown.
 */
export function safeMediaExtension(originalName: string | null, mimeType: string | null): string {
  const fromName = path.extname(originalName ?? "").slice(1).toLowerCase();
  if (MEDIA_EXTENSIONS.has(fromName)) return `.${fromName}`;
  return `.${extensionForMime(mimeType) ?? "bin"}`;
}
