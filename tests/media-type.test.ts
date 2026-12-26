/**
 * @module tests/media-type
 * @description What an uploaded file IS, read from its own bytes (FIX-017). The browser's word is
 * a claim: a page named `x.png` or sent as `audio/mpeg` would otherwise be stored under our domain
 * and opened there with the reader's session.
 */
import { describe, it, expect } from "vitest";

import {
  ACTIVE_MEDIA_CSP,
  canonicalMediaType,
  deliveryPolicyFor,
  SNIFF_BYTES,
} from "../server/services/media/media-type";
import { safeMediaExtension } from "../server/services/media/media-mime";

const bin = (...parts: (string | number[])[]) =>
  Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));

const PNG = bin([0x89], "PNG\r\n", [0x1a, 0x0a, 0, 0, 0, 13], "IHDR");
const JPEG = bin([0xff, 0xd8, 0xff, 0xe0, 0, 16], "JFIF");
const WEBP = bin("RIFF", [0x24, 0, 0, 0], "WEBPVP8 ");
/** `size` is the first box size: 60 is 0x3c, the byte of "<". */
const ftyp = (brand: string, compatible: string[] = [], size = 16 + compatible.length * 4) =>
  bin([0, 0, 0, size], "ftyp", brand, [0, 0, 0, 0], ...compatible, new Array(Math.max(0, size - 16 - compatible.length * 4)).fill(0));
const BMP = bin("BM", [70, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0]);
const ICO = bin([0, 0, 1, 0, 1, 0, 16, 16]);

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const SVG_FULL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<!-- Generator: Adobe Illustrator > 27 -->",
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [',
  '  <!ENTITY ns_svg "http://www.w3.org/2000/svg">',
  "]>",
  SVG,
].join("\n");
const HTML = "<!DOCTYPE html><html><script>alert(1)</script></html>";
const XHTML = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>';

describe("canonicalMediaType: images are named by their bytes", () => {
  it.each([
    ["PNG", PNG, "image/png"],
    ["JPEG", JPEG, "image/jpeg"],
    ["GIF", bin("GIF89a", [1, 0]), "image/gif"],
    ["WebP", WEBP, "image/webp"],
    ["AVIF", ftyp("avif", ["mif1", "miaf"]), "image/avif"],
    ["AVIF under a common brand", ftyp("mif1", ["miaf", "avif"]), "image/avif"],
    ["BMP", BMP, "image/bmp"],
    ["ICO", ICO, "image/x-icon"],
  ])("%s", (_name, bytes, type) => {
    // Whatever image type was claimed, the bytes decide.
    expect(canonicalMediaType(bytes, type)).toBe(type);
    expect(canonicalMediaType(bytes, "image/jpeg")).toBe(type);
  });

  it("reads the claim whatever its case and parameters", () => {
    expect(canonicalMediaType(Buffer.from(SVG), "Image/SVG+XML; charset=utf-8")).toBe("image/svg+xml");
  });

  it("refuses HEIC, TIFF, plain text and an empty file", () => {
    expect(canonicalMediaType(ftyp("heic", ["mif1", "heic"]), "image/heic")).toBeNull();
    expect(canonicalMediaType(bin("II*", [0]), "image/tiff")).toBeNull();
    expect(canonicalMediaType(Buffer.from("BMW is a car, not a picture"), "image/bmp")).toBeNull();
    expect(canonicalMediaType(Buffer.alloc(0), "image/png")).toBeNull();
  });
});

describe("canonicalMediaType: SVG", () => {
  it.each([
    ["bare root", Buffer.from(SVG)],
    ["prologue, comment and DOCTYPE with entities", Buffer.from(SVG_FULL)],
    ["byte order mark", Buffer.from("\ufeff" + SVG_FULL)],
    ["UTF-16", Buffer.from("\ufeff" + SVG_FULL, "utf16le")],
    ["UTF-16, big-endian", Buffer.from("\ufeff" + SVG_FULL, "utf16le").swap16()],
    ["namespace prefix", Buffer.from('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>')],
  ])("accepts: %s", (_name, bytes) => {
    expect(canonicalMediaType(bytes, "image/svg+xml")).toBe("image/svg+xml");
  });

  it("refuses an SVG that claims to be something else", () => {
    // It would be stored as a plain picture and delivered without the script ban.
    expect(canonicalMediaType(Buffer.from(SVG), "image/png")).toBeNull();
    expect(canonicalMediaType(Buffer.from(SVG), "audio/mpeg")).toBeNull();
  });

  it("refuses a comment that never ends and a root that only starts like svg", () => {
    expect(canonicalMediaType(Buffer.from("<!-- " + SVG), "image/svg+xml")).toBeNull();
    expect(canonicalMediaType(Buffer.from("<svgx/>"), "image/svg+xml")).toBeNull();
  });
});

describe("canonicalMediaType: a page is never a media file", () => {
  it.each(["image/svg+xml", "image/png", "audio/mpeg", "video/mp4", "application/pdf"])("HTML as %s", (declared) => {
    expect(canonicalMediaType(Buffer.from(HTML), declared)).toBeNull();
    expect(canonicalMediaType(Buffer.from("\ufeff \r\n\t" + HTML), declared)).toBeNull();
    expect(canonicalMediaType(Buffer.from("\ufeff" + HTML, "utf16le"), declared)).toBeNull();
  });

  it("XHTML hidden behind an XML type nobody has heard of", () => {
    // Browsers parse any `*+xml` as XML and run its scripts.
    for (const declared of ["image/x+xml", "audio/x+xml", "image/svg+xml"]) {
      expect(canonicalMediaType(Buffer.from(XHTML), declared)).toBeNull();
    }
    expect(canonicalMediaType(bin("ID3", [3, 0]), "audio/x+xml")).toBeNull();
  });

  it("a type outside the library", () => {
    for (const declared of ["text/html", "application/octet-stream", "", "image", "audio/"]) {
      expect(canonicalMediaType(PNG, declared)).toBeNull();
    }
  });
});

describe("canonicalMediaType: PDF, audio and video", () => {
  it("PDF by its header, which may follow a few stray bytes", () => {
    expect(canonicalMediaType(Buffer.from("%PDF-1.7\n"), "application/pdf")).toBe("application/pdf");
    expect(canonicalMediaType(Buffer.from("\r\n%PDF-1.4\n"), "application/pdf")).toBe("application/pdf");
    expect(canonicalMediaType(Buffer.from("просто текст"), "application/pdf")).toBeNull();
    expect(canonicalMediaType(Buffer.from("<html>%PDF-1.7"), "application/pdf")).toBeNull();
  });

  it.each([
    ["MP3 with an ID3 tag", bin("ID3", [3, 0]), "audio/mpeg"],
    ["MP3 without a tag", bin([0xff, 0xfb, 0x90, 0]), "audio/mpeg"],
    ["MP4", ftyp("isom", ["isom", "mp41"]), "video/mp4"],
    ["MP4 whose first box is 60 bytes long", ftyp("isom", ["isom"], 60), "video/mp4"],
    ["WebM", bin([0x1a, 0x45, 0xdf, 0xa3]), "video/webm"],
    ["a format we do not know", bin([1, 2, 3, 4]), "video/x-matroska"],
  ])("%s keeps the claimed type", (_name, bytes, declared) => {
    expect(canonicalMediaType(bytes, declared)).toBe(declared);
  });
});

it("looks no further than the first 64 KB", () => {
  expect(SNIFF_BYTES).toBe(65536);
});

describe("safeMediaExtension", () => {
  it.each([
    ["a.jpeg", "image/jpeg", ".jpeg"],
    ["scan.PNG", "image/jpeg", ".png"],
    ["шрифт.woff2", "font/woff2", ".woff2"],
    // Not a media extension: the web server would pick the type of a PAGE by it.
    ["a.html", "audio/mpeg", ".mp3"],
    ["a.js", "application/x-unknown", ".bin"],
    ["a.svg.xhtml", "image/svg+xml", ".svg"],
    ["без расширения", "image/png", ".png"],
    [null, "image/webp", ".webp"],
    [null, null, ".bin"],
  ])("%s, %s -> %s", (name, mime, ext) => {
    expect(safeMediaExtension(name, mime)).toBe(ext);
  });
});

/**
 * Files stored before the upload check existed, and files of imported packages, were never looked
 * into: delivery has to hold on its own.
 */
describe("deliveryPolicyFor", () => {
  it.each(["image/png", "image/tiff", "audio/mpeg", "video/mp4", "font/woff2"])("%s goes out as it is", (type) => {
    expect(deliveryPolicyFor(type)).toEqual({ contentType: type, disposition: "inline", csp: null });
  });

  it("PDF goes out as it is: the browser's viewer does not open under a sandbox", () => {
    expect(deliveryPolicyFor("application/pdf"))
      .toEqual({ contentType: "application/pdf", disposition: "inline", csp: null });
  });

  it("SVG is shown, but may not run scripts", () => {
    expect(deliveryPolicyFor("image/svg+xml"))
      .toEqual({ contentType: "image/svg+xml", disposition: "inline", csp: ACTIVE_MEDIA_CSP });
    expect(deliveryPolicyFor("Image/SVG+XML; charset=utf-8").csp).toBe(ACTIVE_MEDIA_CSP);
    expect(ACTIVE_MEDIA_CSP).toContain("default-src 'none'");
    expect(ACTIVE_MEDIA_CSP).toMatch(/;\s*sandbox$/);
  });

  it.each(["text/html", "application/xhtml+xml", "image/x+xml", "audio/x+xml", "application/octet-stream", ""])(
    "%j is only ever a download", (type) => {
      expect(deliveryPolicyFor(type))
        .toEqual({ contentType: "application/octet-stream", disposition: "attachment", csp: ACTIVE_MEDIA_CSP });
    },
  );
});
