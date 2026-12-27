/**
 * @module tests/helpers/adaptive-package
 * @description An adaptive test as data and as a RUNNING SCORM package: the fixture both hosts
 * are given, and the jsdom window the package is played in over an in-memory `cmi`.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import type JSZip from "jszip";
// @ts-expect-error jsdom ships no type declarations, and this helper is reached from client/src, which tsc checks.
import { JSDOM } from "jsdom";

export type FlowMode = "linear_by_topics" | "router_by_topics";
export const FLOWS: FlowMode[] = ["linear_by_topics", "router_by_topics"];
export const TEST_ID = "adaptive-sections-run";
export const A = "topic-a";
export const B = "topic-b";
export const NAMES: Record<string, string> = { [A]: "Тема А", [B]: "Тема Б" };

export function question(id: string, topicId: string, difficulty: number) {
  return {
    id, topicId, type: "single", prompt: `Вопрос ${id}`,
    dataJson: { options: ["верно", "неверно"] }, correctJson: { correctIndex: 0 },
    points: 1, difficulty, mediaUrl: null, mediaType: null, shuffleAnswers: false,
    feedback: null, feedbackMode: "general", feedbackCorrect: null,
    feedbackIncorrect: null, createdAt: new Date(), updatedAt: new Date(),
  };
}

export function level(topicId: string, index: number, name: string, min: number, max: number) {
  return {
    id: `lvl-${topicId}-${index}`, topicId, levelIndex: index, levelName: name,
    minDifficulty: min, maxDifficulty: max, questionsCount: 2,
    passThreshold: 100, passThresholdType: "percent", feedback: null, links: [],
  };
}

export function page(id: string, position: string, kind: string, topicId: string | null, title: string, sortOrder = 0) {
  return {
    id, testId: TEST_ID, topicId, position, mode: "template", type: "info", kind,
    templateKey: kind === "router" ? "router.menu" : "info.text", sortOrder,
    valuesJson: { values: { title }, placeholderStyles: {} },
    autoAdvance: false, autoAdvanceDelayMs: null, createdAt: new Date(), updatedAt: new Date(),
  } as Record<string, unknown>;
}

export interface FixtureOptions {
  flow: FlowMode;
  topics?: string[];
  test?: Record<string, unknown>;
  pages?: Array<Record<string, unknown>>;
}

/** Three levels of two questions per topic; the engine starts from the middle one. */
export function fixture({ flow, topics = [A, B], test = {}, pages = [] }: FixtureOptions) {
  return {
    test: {
      id: TEST_ID, title: "Адаптивный по разделам", description: "", mode: "adaptive",
      showDifficultyLevel: false, overallPassRuleJson: { type: "percent", value: 80 }, webhookUrl: null,
      feedback: null, timeLimitMinutes: null, maxAttempts: null, showCorrectAnswers: false,
      startPageContent: null, published: true, status: "published", folderId: null,
      designSettingsJson: { templateId: "default", params: {} }, flowPolicyJson: { mode: flow },
      createdAt: new Date(), updatedAt: new Date(), ...test,
    },
    sections: topics.map((id, i) => ({
      id: `s-${id}`, testId: TEST_ID, topicId: id, drawCount: 6, sortOrder: i, required: true,
      topicPassRuleJson: null, timeLimitMinutes: null, feedbackJson: null,
      topic: { id, name: NAMES[id], description: "", feedback: null, createdAt: new Date(), updatedAt: new Date() },
      questions: [10, 20, 40, 50, 80, 90].map((d) => question(`${id}-${d}`, id, d)), courses: [], events: [],
    })),
    adaptiveSettings: {
      topicSettings: topics.map((id) => ({ topicId: id, enabled: true, failureFeedback: null, failureLinks: [] })),
      levels: topics.flatMap((id) => [
        level(id, 0, "Базовый", 0, 33), level(id, 1, "Средний", 34, 66), level(id, 2, "Продвинутый", 67, 100),
      ]),
    },
    contentPages: [...(flow === "router_by_topics" ? [page("cp-router", "before", "router", null, "Разделы")] : []), ...pages],
    designSettings: { templateId: "default", params: {} },
    telemetry: null,
  };
}

/**
 * The shared `TBTemplate` bundle. Under vitest `getSharedRuntimeBundle` returns `""` (esbuild fails
 * in the jsdom environment), so the SAME builder runs in a child process.
 */
export function sharedRuntimeBundle(): string {
  const cli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  return execFileSync(
    process.execPath,
    [cli, "-e", "import('./server/scorm/builders/shared-runtime.ts').then(async (m) => process.stdout.write(await m.buildSharedRuntimeBundle()))"],
    { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, VITEST: "", NODE_ENV: "development" } },
  );
}

export const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens one SCO session over `cmi`; a second call with the same `cmi` is a reload. */
export async function openSco(
  zip: JSZip,
  cmi: Record<string, string>,
  env: { bundle: string; windows: any[]; errors: string[] },
) {
  const html = await zip.file("index.html")!.async("string");
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  const dom = new JSDOM(html.replace(/<script[^>]*src="[^"]+"[^>]*><\/script>/g, ""), {
    runScripts: "dangerously", url: "http://localhost/index.html", pretendToBeVisual: true,
  });
  const w = dom.window as any;
  env.windows.push(w);
  w.API_1484_11 = {
    Initialize: () => "true", Terminate: () => "true", Commit: () => "true",
    GetValue: (k: string) => cmi[k] ?? "",
    SetValue: (k: string, v: string) => { cmi[k] = String(v); return "true"; },
    GetLastError: () => "0", GetErrorString: () => "", GetDiagnostic: () => "",
  };
  w.fetch = async (u: string) => {
    const f = zip.file(String(u).replace("http://localhost/", "").replace(/^\.\//, ""));
    if (!f) return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
    const t = await f.async("string");
    return { ok: true, status: 200, text: async () => t, json: async () => JSON.parse(t) };
  };
  w.console.log = () => undefined;
  w.addEventListener("error", (e: any) => env.errors.push(String(e.message)));
  for (const src of scripts) {
    if (src.startsWith("vendor/")) continue; // PDF export libraries
    const el = w.document.createElement("script");
    // In the real package the shared bundle is the FIRST part of app.js.
    el.textContent = (src === "app.js" ? env.bundle + "\n;\n" : "") + (await zip.file(src)!.async("string"));
    w.document.body.appendChild(el);
  }
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  w.dispatchEvent(new w.Event("load"));
  for (let i = 0; i < 60 && !w.document.querySelector("#app [data-action]"); i++) await settle(50);
  await settle(50);
  return w;
}

export async function click(w: any, selector: string): Promise<boolean> {
  const el = [...w.document.querySelectorAll(selector)].find((x: any) => !x.disabled) as HTMLElement | undefined;
  if (!el) return false;
  el.click();
  await settle(20);
  return true;
}
