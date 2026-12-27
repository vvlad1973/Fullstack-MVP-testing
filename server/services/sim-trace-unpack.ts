/**
 * @module server/services/sim-trace-unpack
 *
 * Unpacking of a scenario trace chunk under a cap, shared by the intake
 * ({@link module:server/services/sim-trace-intake}) and by the reading for analytics
 * ({@link module:server/services/analytics/sim-trace-load}).
 *
 * The size of a gzip body says nothing about the size of what is inside: half a megabyte of it can
 * unfold into half a gigabyte. `node:zlib` is therefore told where to stop, and the memory a chunk
 * takes is bounded before the first byte of it is trusted. The player closes a chunk at 256 KB and
 * stops recording pointer moves at 2 MB per run, so an honest trace is far from both caps.
 */
import { gunzipSync } from "node:zlib";

/** What one chunk may unpack to. */
export const SIM_TRACE_CHUNK_MAX_UNPACKED_BYTES = 2 * 1024 * 1024;

/** What the chunks of one run may unpack to while the run is being read. */
export const SIM_TRACE_RUN_MAX_UNPACKED_BYTES = 8 * 1024 * 1024;

/** Why a body did not unpack: it is larger than the cap, or it is not a whole gzip stream. */
export type UnpackFailure = "too_large" | "damaged";

/**
 * Unpack the body of a chunk.
 *
 * @param encoding How the body is packed; `json` is stored as it is.
 * @param body The bytes.
 * @param maxBytes The cap of the result.
 * @returns The unpacked bytes, or why there are none.
 */
export function unpackTraceBody(
  encoding: "gzip" | "json",
  body: Buffer,
  maxBytes: number = SIM_TRACE_CHUNK_MAX_UNPACKED_BYTES,
): Buffer | UnpackFailure {
  if (encoding === "json") return body.length > maxBytes ? "too_large" : body;
  try {
    return gunzipSync(body, { maxOutputLength: maxBytes });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "too_large" : "damaged";
  }
}
