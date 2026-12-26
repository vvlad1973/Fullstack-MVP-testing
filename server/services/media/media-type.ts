/**
 * @module server/services/media/media-type
 *
 * What an uploaded file is (FIX-017). The media type a browser sends is a claim about the file, and
 * a stored file is later opened on our own domain with the reader's session: a page accepted as a
 * picture would run its scripts there. So a picture, an SVG and a PDF are recognised by their own
 * bytes, and nothing that starts like markup passes as sound or video.
 *
 * Audio and video are otherwise taken at their word: the formats are many, authors' files come from
 * everywhere, and delivery never lets a browser treat them as a page.
 *
 * Delivery does not rely on the check at the door: files stored before it, and files of imported
 * packages, were never looked into. {@link deliveryPolicyFor} says how to send any of them safely.
 *
 * Pure module: no database, no filesystem.
 */

/** How much of the file is enough to tell: the longest honest SVG prologue fits several times over. */
export const SNIFF_BYTES = 65536;

/** Whether `text` stands at `offset` of the file, byte for byte. */
function has(head: Buffer, offset: number, text: string): boolean {
  return head.length >= offset + text.length && head.toString("latin1", offset, offset + text.length) === text;
}

/** Sizes of the bitmap headers in use; the two letters `BM` alone would pass any text. */
const BMP_HEADER_SIZES: readonly number[] = [12, 40, 52, 56, 64, 108, 124];

/** AVIF is an ISO container: the brand is the major one or one of the compatible ones. */
function isAvif(head: Buffer): boolean {
  if (!has(head, 4, "ftyp")) return false;
  const end = Math.min(head.readUInt32BE(0), head.length);
  for (let at = 8; at + 4 <= end; at += 4) {
    if (at === 12) continue; // the minor version, not a brand
    if (has(head, at, "avif") || has(head, at, "avis")) return true;
  }
  return false;
}

/** The media type of a raster picture browsers can show, or `null`. */
function rasterType(head: Buffer): string | null {
  if (has(head, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (has(head, 0, "\xff\xd8\xff")) return "image/jpeg";
  if (has(head, 0, "GIF87a") || has(head, 0, "GIF89a")) return "image/gif";
  if (has(head, 0, "RIFF") && has(head, 8, "WEBP")) return "image/webp";
  if (head.length >= 18 && has(head, 0, "BM") && BMP_HEADER_SIZES.includes(head.readUInt32LE(14))) return "image/bmp";
  if (has(head, 0, "\x00\x00\x01\x00") && head.length >= 6 && head.readUInt16LE(4) > 0) return "image/x-icon";
  return isAvif(head) ? "image/avif" : null;
}

/** The beginning of the file as text; UTF-16 is recognised by its byte order mark, as browsers do. */
function headText(head: Buffer): string {
  const even = head.subarray(0, head.length - (head.length % 2));
  if (has(head, 0, "\xff\xfe")) return even.toString("utf16le").slice(1);
  if (has(head, 0, "\xfe\xff")) return Buffer.from(even).swap16().toString("utf16le").slice(1);
  if (has(head, 0, "\xef\xbb\xbf")) return head.toString("utf8", 3);
  return head.toString("utf8");
}

/** Whether the first thing in the text is a tag, a comment or a declaration. */
function startsWithMarkup(text: string): boolean {
  return /^\s*</.test(text);
}

/**
 * Whether the root element is `<svg>`. The prologue — the XML declaration, processing
 * instructions, comments and a DOCTYPE with its entity list — is skipped, everything else is not:
 * what the document is, its root says.
 */
function isSvg(text: string): boolean {
  let at = 0;
  for (;;) {
    while (/\s/.test(text.charAt(at))) at += 1;
    let end: number;
    if (text.startsWith("<!--", at)) {
      end = text.indexOf("-->", at + 4);
      if (end < 0) return false;
      at = end + 3;
    } else if (text.startsWith("<?", at)) {
      end = text.indexOf("?>", at + 2);
      if (end < 0) return false;
      at = end + 2;
    } else if (/^<!doctype/i.test(text.slice(at, at + 9))) {
      end = text.indexOf(">", at);
      const subset = text.indexOf("[", at);
      if (subset >= 0 && subset < end) {
        const close = text.indexOf("]", subset);
        end = close < 0 ? -1 : text.indexOf(">", close);
      }
      if (end < 0) return false;
      at = end + 1;
    } else {
      return /^<(?:[\w.-]+:)?svg[\s/>]/.test(text.slice(at, at + 256));
    }
  }
}

/**
 * The media type an uploaded file may be stored under.
 *
 * @param head First {@link SNIFF_BYTES} bytes of the file (the whole file when it is shorter).
 * @param declared Media type sent by the browser; case and parameters do not matter.
 * @returns For a picture — the type its bytes name, whatever picture type was claimed; for SVG and
 *   PDF — the claimed type, once the bytes confirm it; for audio and video — the claimed type,
 *   unless the file starts like markup. `null` when the file is not accepted.
 */
export function canonicalMediaType(head: Buffer, declared: string): string | null {
  const type = declared.split(";")[0].trim().toLowerCase();
  const text = headText(head);

  if (type.startsWith("image/")) {
    const raster = rasterType(head);
    if (raster) return raster;
    return type === "image/svg+xml" && isSvg(text) ? type : null;
  }
  if (startsWithMarkup(text)) return null;
  // The header may follow a few stray bytes: readers look for it within the first kilobyte.
  if (type === "application/pdf") return head.subarray(0, 1024).includes("%PDF-") ? type : null;
  // No "+": browsers parse any `*+xml` type as a document and run its scripts.
  return /^(?:audio|video)\/[\w.-]+$/.test(type) ? type : null;
}

/**
 * Policy of an answer whose body may carry scripts: nothing runs, nothing is loaded, and `sandbox`
 * gives the document an origin of its own. A picture in `<img>` is not affected by it.
 */
export const ACTIVE_MEDIA_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox";

/** How to send a stored file; `X-Content-Type-Options: nosniff` goes with every answer besides. */
export interface DeliveryPolicy {
  contentType: string;
  disposition: "inline" | "attachment";
  /** `Content-Security-Policy` of the answer, or `null` when the type cannot run anything. */
  csp: string | null;
}

/**
 * Decide how a stored file is sent, by the media type it is registered under.
 *
 * @param mimeType Media type from the registry or, inside a package, from the extension.
 * @returns Pictures, sound, video and fonts — as they are; PDF — as it is, because the browser's
 *   viewer does not open under a sandbox; SVG — shown, with scripts banned; anything else — a
 *   download of unknown bytes, so that a page never opens as one.
 */
export function deliveryPolicyFor(mimeType: string): DeliveryPolicy {
  const type = mimeType.split(";")[0].trim().toLowerCase();
  // No "+": `image/x+xml` is an XML document to a browser, whatever it is called.
  if (type === "application/pdf" || /^(?:image|audio|video|font)\/[\w.-]+$/.test(type)) {
    return { contentType: mimeType, disposition: "inline", csp: null };
  }
  if (type === "image/svg+xml") return { contentType: mimeType, disposition: "inline", csp: ACTIVE_MEDIA_CSP };
  return { contentType: "application/octet-stream", disposition: "attachment", csp: ACTIVE_MEDIA_CSP };
}
