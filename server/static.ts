/**
 * @module server/static
 *
 * Serving the built client in production. In development Vite does it (`server/vite.ts`).
 */
import express, { type Express } from "express";
import fs from "fs";
import path from "path";

/**
 * Serves the built client: its files and the application page for every other address.
 *
 * @param app the server
 * @param distPath folder of the build
 */
export function serveStatic(app: Express, distPath = path.resolve(__dirname, "public")) {
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  // Cache policy for the SPA — fixes «another user still sees the old UI after a
  // deploy». Without it Express serves everything as `Cache-Control: public,
  // max-age=0` (no explicit `no-cache`), so a stale `index.html` in a browser or a
  // shared proxy keeps pointing clients at the PREVIOUS hashed asset bundles.
  //   - Vite hashed assets under `assets/` are content-addressed → cache forever.
  //   - `index.html` (and other unhashed root files) MUST revalidate every load.
  //     `no-cache` = "revalidate before use" (304 via ETag when unchanged), NOT
  //     "never cache" — so a deploy is picked up on the next navigation.
  app.use(
    express.static(distPath, {
      setHeaders: (res, filePath) => {
        const underAssets = path.relative(distPath, filePath).split(path.sep)[0] === "assets";
        res.setHeader(
          "Cache-Control",
          underAssets ? "public, max-age=31536000, immutable" : "no-cache",
        );
      },
    }),
  );

  // A file of the previous build, asked for by a tab opened before the release. Answered with the page
  // below, it would arrive as HTML with code 200, and the client could not tell that the file is gone.
  app.use("/assets", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(404).type("txt").send("Not found");
  });

  // SPA fallback → index.html, always revalidated so a new deploy loads immediately.
  app.use("/{*splat}", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
