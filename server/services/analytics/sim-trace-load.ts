/**
 * @module server/services/analytics/sim-trace-load
 * @description Step П6 (PLAN_sim_trace_analytics.md, task 1): loading the stored full trace of scenario runs for
 * analytics. A chunk is stored as it came — gzip bytes or JSON text (`sim_traces.encoding`); this module decodes it
 * with the standard `node:zlib` and hands the chunks of each run to `shared/sim/trace-read`. A chunk that does not
 * decode, does not parse or is not a readable chunk is left out, so reading shows it as a gap rather than failing
 * the whole run. The same goes for a chunk that unpacks past its cap and for the rest of a run that has spent its
 * own: chunks stored before the intake began to check them must not take the server down when they are read.
 *
 * Reading only: nothing here writes, and grading never reads the trace.
 */
import { storage } from "../../storage";
import { isTraceChunk, readTrace, type ReadTrace } from "@shared/sim/trace-read";
import type { TraceChunk } from "@shared/sim/trace-codec";
import { simTraceRunKey, type SimTraceRunKey } from "../../storage/sim-trace-keys";
import {
  SIM_TRACE_CHUNK_MAX_UNPACKED_BYTES, SIM_TRACE_RUN_MAX_UNPACKED_BYTES, unpackTraceBody,
} from "../sim-trace-unpack";

/** Read the unpacked bytes of a chunk; `null` — not a chunk of a format this version knows. */
function parseChunk(unpacked: Buffer): TraceChunk | null {
  try {
    const parsed: unknown = JSON.parse(unpacked.toString("utf8"));
    return isTraceChunk(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Decode a stored chunk body.
 *
 * @param encoding `sim_traces.encoding`.
 * @param body The stored bytes.
 * @returns The chunk, or `null` when the body is damaged, too large or of an unknown format.
 */
export function decodeStoredTraceChunk(encoding: "gzip" | "json", body: Buffer): TraceChunk | null {
  const unpacked = unpackTraceBody(encoding, body);
  return typeof unpacked === "string" ? null : parseChunk(unpacked);
}

/**
 * Load and read the traces of a set of runs of one question.
 *
 * @param questionId The scenario question.
 * @param runs The runs.
 * @returns The read trace of each run that has at least one stored chunk, keyed by `simTraceRunKey`.
 */
export async function loadRunTraces(questionId: string, runs: readonly SimTraceRunKey[]): Promise<Map<string, ReadTrace>> {
  const stored = await storage.getSimTraceChunks(questionId, runs);
  /** `left` — bytes the run may still unpack to. */
  const byRun = new Map<string, { run: string; chunks: TraceChunk[]; left: number }>();
  for (const row of stored) {
    const key = simTraceRunKey({ ...row.owner, runStartedAt: row.runStartedAt });
    let entry = byRun.get(key);
    if (!entry) {
      entry = { run: row.runStartedAt, chunks: [], left: SIM_TRACE_RUN_MAX_UNPACKED_BYTES };
      byRun.set(key, entry);
    }
    if (entry.left <= 0) continue;
    const cap = Math.min(SIM_TRACE_CHUNK_MAX_UNPACKED_BYTES, entry.left);
    const unpacked = unpackTraceBody(row.encoding, row.body, cap);
    if (typeof unpacked === "string") {
      // The bytes up to the cap were unpacked before the chunk was given up on: they count too.
      if (unpacked === "too_large") entry.left -= cap;
      continue;
    }
    entry.left -= unpacked.length;
    const chunk = parseChunk(unpacked);
    if (chunk) entry.chunks.push(chunk);
  }
  const out = new Map<string, ReadTrace>();
  for (const [key, { run, chunks }] of byRun) out.set(key, readTrace(run, chunks));
  return out;
}
