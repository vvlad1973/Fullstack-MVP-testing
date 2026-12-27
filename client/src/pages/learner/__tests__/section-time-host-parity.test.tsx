/**
 * @module pages/learner/__tests__/section-time-host-parity.test
 * @description A STANDARD test split into topics, both hosts: the same steps, including letting
 * the time of a topic run out, must give the same screens in the same order.
 *
 * The web side is the real page over the real `/api/attempts` router and an in-memory attempt,
 * the package side a real SCORM package in jsdom; both clocks are real, with limits of seconds.
 * The template screens of the web are doubles that name the screen asked for.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import session from "express-session";
import request from "supertest";
import JSZip from "jszip";

const { navigateSpy, toastSpy, db, storageMock } = vi.hoisted(() => {
  const db: { data: any; attempt: any } = { data: null, attempt: null };
  const copy = <T,>(v: T): T => (v == null ? v : structuredClone(v));
  const questions = () => db.data.sections.flatMap((s: any) => s.questions);
  const storage: Record<string, any> = {
    // A draft is delivered from the live content; a publication snapshot is not the subject.
    getTest: async () => copy({ ...db.data.test, status: "draft" }),
    getLatestSnapshot: async () => undefined,
    getAttempt: async () => copy(db.attempt),
    getAttemptsByUserAndTest: async () => (db.attempt ? [copy(db.attempt)] : []),
    replaceOpenAttempt: async (row: any) => {
      db.attempt = copy({ id: "at1", sectionTimerJson: null, timerStartedAt: null, ...row });
      return copy(db.attempt);
    },
    updateOpenAttempt: async (_id: string, patch: any) => {
      if (db.attempt.finishedAt) return undefined;
      Object.assign(db.attempt, copy(patch));
      return copy(db.attempt);
    },
    startAttemptTimer: async () => (db.attempt.timerStartedAt ??= new Date()),
    // One page, one request at a time: nobody writes in between.
    saveAttemptStep: async (read: any, patch: any) => storage.updateOpenAttempt(read.id, patch),
    getUser: async () => ({ id: "u1", name: "U", status: "active", mustChangePassword: false, gdprConsent: true }),
    getUserRoles: async () => ["learner"],
    getCurrentAssignmentId: async () => null,
    getTopics: async () => db.data.sections.map((s: any) => ({ id: s.topicId, name: s.topic.name })),
    getTopic: async (id: string) => db.data.sections.find((s: any) => s.topicId === id)?.topic,
    getTestSections: async () => copy(db.data.sections.map(({ questions: _q, topic: _t, ...s }: any) => s)),
    getQuestionsByTopic: async (id: string) => copy(questions().filter((q: any) => q.topicId === id)),
    getQuestionsByIds: async (ids: string[]) => copy(questions().filter((q: any) => ids.includes(q.id))),
    getAdaptiveTopicSettingsByTest: async () => [],
    getAdaptiveLevelsByTest: async () => [],
    getContentPages: async () => copy(db.data.contentPages),
    getDeliveryCounts: async () => new Map(),
    recordDeliveries: async () => undefined,
  };
  // Whatever else the routes read is empty in this test.
  const storageMock = new Proxy(storage, { get: (t, key: string) => t[key] ?? (async () => []) });
  return { navigateSpy: vi.fn(), toastSpy: vi.fn(), db, storageMock };
});

vi.mock("../../../../../server/storage", () => ({ storage: storageMock }));
vi.mock("../../../../../server/db", () => ({ db: {} }));
vi.mock("wouter", () => ({
  useParams: () => ({ testId: "adaptive-sections-run" }),
  useLocation: () => ["/learner/test/adaptive-sections-run", navigateSpy],
}));
vi.mock("@skillum/ui-kit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skillum/ui-kit")>()),
  useToast: () => ({ push: toastSpy, dismiss: vi.fn(), clear: vi.fn() }),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "u1", magicScope: null } }) }));
vi.mock("@/features/learner/attempt-report", () => ({ downloadAttemptReport: vi.fn() }));
vi.mock("@/components/template-screen", () => ({
  TemplateScreen: (props: any) => props.context?.review ? (
    <div data-testid="review">
      <button data-testid="review-back" onClick={() => props.onAction?.("review-back")}>back</button>
      <button data-testid="finish-review" onClick={() => props.onAction?.("finish-review")}>finish</button>
    </div>
  ) : props.context?.sectionResult ? (
    <button data-testid="section-results" onClick={() => props.onAction?.("section-continue")}>go on</button>
  ) : (
    <div>
      <button data-testid="start" onClick={() => props.onAction?.("start-test")}>start</button>
      <button data-testid="resume" onClick={() => props.onAction?.("resume")}>resume</button>
    </div>
  ),
}));
vi.mock("../template-content-screen", () => ({
  TemplateContentScreen: (props: any) => (
    <div data-testid="content" data-page={props.page.id}>
      <div dangerouslySetInnerHTML={{ __html: props.bodyHtml ?? "" }}
        onClick={(e) => {
          const action = (e.target as HTMLElement).closest("[data-action]")?.getAttribute("data-action");
          if (action) props.onBodyAction?.(action);
        }} />
      {props.onBack ? <button data-testid="back" onClick={props.onBack}>back</button> : null}
      <button data-testid="next" disabled={!!props.nextDisabled} onClick={props.onNext}>next</button>
    </div>
  ),
}));
vi.mock("../template-question-screen", () => ({
  TemplateQuestionScreen: (props: any) => (
    <div data-testid="question" data-question={props.question.id}>
      <button data-testid="right" onClick={() => props.onAnswer(0)}>right</button>
      <button data-testid="wrong" onClick={() => props.onAnswer(1)}>wrong</button>
      <button data-testid="q-primary" onClick={() => props.onNavAction(buildQuestionNav(props.nav).primaryAction)}>go</button>
      <button data-testid="q-skip" onClick={() => props.onNavAction("answer-skip")}>skip</button>
    </div>
  ),
}));

/** The page's own «time is up» handler, so a test can deliver the signal late. */
let expire: (topicId: string, reason: "time") => void = () => {};
vi.mock("../use-section-timer", async (importOriginal) => {
  const real = await importOriginal<typeof import("../use-section-timer")>();
  return {
    ...real,
    useSectionTimer: (args: Parameters<typeof real.useSectionTimer>[0]) => {
      expire = args.onExpire;
      return real.useSectionTimer(args);
    },
  };
});

import { buildQuestionNav } from "@shared/template/question-nav";
import attemptsRouter from "../../../../../server/routes/attempts";
import { generateScormPackage } from "../../../../../server/scorm-exporter";
import {
  A, B, click, openSco, page, settle, sharedRuntimeBundle,
} from "../../../../../tests/helpers/adaptive-package";
import { standardFixture, ZONE_PAGES } from "../../../../../tests/helpers/standard-sections";
import { screenTemplatesBody } from "./screen-templates-mock";
import TakeTestPage from "../take-test";

const app = express();
app.use(express.json());
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req: any, _res, next) => { req.session.userId = "u1"; next(); });
app.use("/api", attemptsRouter);

/** How long the answer with the results of a section is held back, ms. */
let resultDelay = 0;
/** The template has no layout for content pages. */
let noContent = false;
/** The page's requests go to the real router; the screens it cannot draw here get a stub. */
async function appFetch(input: string, init?: any) {
  const url = String(input);
  if (url === "/api/learner/tests") {
    const t = db.data.test;
    return reply(200, [{ ...t, sections: db.data.sections, inProgressAttemptId: db.attempt && !db.attempt.finishedAt ? db.attempt.id : null, completedAttempts: 0 }]);
  }
  if (url.includes("/screen-templates")) {
    return reply(200, screenTemplatesBody(url, (name) => (noContent && name === "content" ? null : { layout: "<div></div>", design: {} })));
  }
  if (resultDelay && url.endsWith("/section-result")) await settle(resultDelay);
  const res = init?.method === "POST"
    ? await request(app).post(url).send(init.body ? JSON.parse(init.body) : {})
    : await request(app).get(url);
  return reply(res.status, res.body);
}
const reply = (status: number, body: unknown) => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
});


/**
 * What the learner does on each question of a topic; «wait» lets the time of the topic run out,
 * «draft» does so with an option chosen but not sent.
 */
type Step = "right" | "wrong" | "skip" | "wait" | "draft";
type Plan = Array<[topic: string, steps: Step[]]>;

const LIMIT = 0.05; // 3 s
const PATIENCE = 6000;

/** The name both hosts give a content page. */
const pageName = (id: string) => (id === "cp-router" ? "меню" : id);

function webScreen(): string {
  if (navigateSpy.mock.calls.length) return "итоги";
  if (screen.queryByTestId("review")) return "обзор";
  if (screen.queryByTestId("section-results")) return "итоги раздела";
  const q = screen.queryByTestId("question");
  if (q) return q.dataset.question!;
  const c = screen.queryByTestId("content");
  return c ? pageName(c.dataset.page!) : "";
}

function packScreen(w: any): string {
  if (w.state.submitted) return "итоги";
  if (w.state.phase === "review") return "обзор";
  if (w.state.phase === "sectionResults") return "итоги раздела";
  if (w.state.phase === "question") return w.state.flatQuestions[w.state.currentIndex].question.id;
  return pageName(w.currentPageItem()?.page?.id ?? "");
}

/** Waits until the screen is another one than `from`. */
async function changed(read: () => string, from: string, patience = 2500): Promise<string> {
  const until = Date.now() + patience;
  while (Date.now() < until) {
    await act(async () => { await settle(25); });
    const now = read();
    if (now && now !== from) return now;
  }
  return `застрял: ${from}`;
}

interface Host { read(): string; pick(topic: string): Promise<void>; next(at: string): Promise<void>; step(s: Step): Promise<void> }

/** Walks the test to its results and lists the screens seen. */
async function walk(host: Host, plan: Plan): Promise<string[]> {
  const topics = plan.map(([t]) => t);
  const steps = Object.fromEntries(plan.map(([t, s]) => [t, [...s]]));
  const seen: string[] = [];
  let at = await changed(host.read, "");
  for (let i = 0; i < 60; i++) {
    // The draw shuffles the questions, so a question is named by its topic alone.
    seen.push(at.replace(/^(topic-\w)-\d+$/, "вопрос $1"));
    if (at === "итоги" || at.startsWith("застрял")) break;
    const topic = at.match(/^(topic-\w)-\d+$/)?.[1];
    const step = topic ? (steps[topic]?.shift() ?? "right") : null;
    if (step) await host.step(step);
    else if (at === "меню" && topics.length) await host.pick(topics.shift()!);
    else await host.next(at);
    at = await changed(host.read, at, step === "wait" || step === "draft" ? PATIENCE : undefined);
  }
  return seen;
}

const press = async (id: string) => { await act(async () => { fireEvent.click(screen.getByTestId(id)); }); };

async function startWeb() {
  navigateSpy.mockClear();
  toastSpy.mockClear();
  db.attempt = null;
  return mountWeb("start");
}
/** Mounts the page; the server is asked about the section clock often enough for a limit of seconds. */
async function mountWeb(first: string) {
  vi.stubGlobal("fetch", appFetch);
  const real = window.setInterval.bind(window);
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: any, ms: number) => real(fn, ms === 10_000 ? 150 : ms)) as any);
  render(<TakeTestPage />);
  fireEvent.click(await screen.findByTestId(first));
}
const web: Host = {
  read: webScreen,
  pick: async (topic) => {
    const card = screen.getByTestId("content").querySelector(`[data-action="router-select:${topic}"]`);
    expect(card, `card of ${topic}`).not.toBeNull();
    await act(async () => { fireEvent.click(card!); });
  },
  next: (at) => press(at === "обзор" ? "finish-review" : at === "итоги раздела" ? "section-results" : "next"),
  step: async (s) => {
    if (s === "wait") return;
    if (s === "skip") return press("q-skip");
    if (s === "draft") return press("right");
    const at = webScreen();
    await press(s);
    await press("q-primary");
    if (webScreen() === at) await press("q-primary");
  },
};
async function onWeb(plan: Plan) {
  await startWeb();
  const screens = await walk(web, plan);
  cleanup();
  vi.restoreAllMocks();
  return { screens, points: db.attempt.resultJson?.totalEarnedPoints ?? null };
}

let bundle = "";
const windows: any[] = [];
const errors: string[] = [];
const pack = (w: any): Host => ({
  read: () => packScreen(w),
  pick: async (topic) => { expect(await click(w, `[data-action="router-select:${topic}"]`)).toBe(true); },
  next: async (at) => {
    if (at === "обзор") await click(w, "[data-action=finish-review]");
    else await click(w, "[data-nav=next], [data-action=section-continue]");
  },
  step: async (s) => {
    if (s === "wait") return;
    if (s === "skip") { await click(w, "[data-action=answer-skip]"); return; }
    if (s === "draft") { await click(w, "[data-action='select:0']"); return; }
    await click(w, `[data-action='select:${s === "right" ? 0 : 1}']`);
    const at = packScreen(w);
    const primary = "[data-action=answer-submit], [data-action=answer-next], [data-action=test-finish]";
    await click(w, primary);
    if (packScreen(w) === at) await click(w, primary);
  },
});
async function inPackage(plan: Plan) {
  const zip = await JSZip.loadAsync(await generateScormPackage(structuredClone(db.data) as never));
  vi.unstubAllGlobals();
  const w = await openSco(zip, {}, { bundle, windows, errors });
  await click(w, "[data-action=start-test]");
  const screens = await walk(pack(w), plan);
  return { screens, points: w.calculateResults().earnedPoints };
}

const IDENT = path.resolve(process.cwd(), "uploads", "scorm", "identifiers.json");
let identSnapshot: Buffer | null = null;
beforeAll(() => {
  identSnapshot = fs.existsSync(IDENT) ? fs.readFileSync(IDENT) : null;
  bundle = sharedRuntimeBundle();
}, 60000);
afterAll(() => {
  if (identSnapshot) fs.writeFileSync(IDENT, identSnapshot);
  else if (fs.existsSync(IDENT)) fs.rmSync(IDENT);
});
afterEach(() => {
  cleanup();
  for (const w of windows.splice(0)) w.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(errors.splice(0)).toEqual([]);
});

/** Loads one test into both hosts and compares the two walks with the expected one. */
async function same(o: Parameters<typeof standardFixture>[0], plan: Plan, expected: string[], points: number) {
  db.data = standardFixture(o);
  const onPage = await onWeb(plan);
  const inSco = await inPackage(plan);
  expect(inSco.screens, "пакет").toEqual(expected);
  expect(onPage.screens, "веб").toEqual(expected);
  expect({ pack: inSco.points, web: onPage.points }).toEqual({ pack: points, web: points });
}
const pre = (t: string) => `cp-pre-${t}`;
const post = (t: string) => `cp-post-${t}`;
const FULL: Step[] = ["right", "right"];
const review = { allowReturnToUnanswered: true };

describe("меню разделов", () => {
  const flow = "router_by_topics" as const;
  const topicRun = (t: string, asked: number, tail: string[] = []) =>
    [pre(t), ...Array<string>(asked).fill(`вопрос ${t}`), post(t), ...tail, "итоги раздела", "меню"];

  it("без лимитов: каждая страница автора один раз и на своём месте", () =>
    same({ flow }, [[A, FULL], [B, ["right", "wrong"]]],
      ["cp-before", "меню", ...topicRun(A, 2), ...topicRun(B, 2), "cp-end", "итоги"], 3), 60000);

  it.each([["первая в выдаче", A, B], ["последняя в выдаче", B, A]])("время вышло, тема %s", (_n, t, other) =>
    same({ flow, limits: { [t]: LIMIT } }, [[t, ["right", "wait"]], [other, FULL]],
      ["cp-before", "меню", ...topicRun(t, 2), ...topicRun(other, 2), "cp-end", "итоги"], 3), 60000);

  it("последняя в выдаче тема пройдена первой: её последний вопрос не завершает тест", () =>
    same({ flow }, [[B, FULL], [A, FULL]],
      ["cp-before", "меню", ...topicRun(B, 2), ...topicRun(A, 2), "cp-end", "итоги"], 4), 60000);

  it("время вышло на выбранном, но не отправленном ответе: без возврата к вопросам он засчитан", () =>
    same({ flow, limits: { [A]: LIMIT } }, [[A, ["draft"]], [B, FULL]],
      ["cp-before", "меню", ...topicRun(A, 1), ...topicRun(B, 2), "cp-end", "итоги"], 3), 60000);

  it("время вышло на первом вопросе", () =>
    same({ flow, limits: { [A]: LIMIT } }, [[A, ["wait"]], [B, FULL]],
      ["cp-before", "меню", ...topicRun(A, 1), ...topicRun(B, 2), "cp-end", "итоги"], 2), 60000);

  it("время вышло во всех темах", () =>
    same({ flow, limits: { [A]: LIMIT, [B]: LIMIT } }, [[A, ["wait"]], [B, ["right", "wait"]]],
      ["cp-before", "меню", ...topicRun(A, 1), ...topicRun(B, 2), "cp-end", "итоги"], 1), 60000);

  it("обзор после страниц темы", () =>
    same({ flow, test: { ...review, allowAnswerChange: true } }, [[A, FULL], [B, FULL]],
      ["cp-before", "меню", ...topicRun(A, 2, ["обзор"]), ...topicRun(B, 2, ["обзор"]), "cp-end", "итоги"], 4), 60000);

  it("без итогов раздела и без страниц", () =>
    same({ flow, limits: { [B]: LIMIT }, pages: [], test: { showSectionResults: false } }, [[B, ["wait"]], [A, FULL]],
      ["меню", `вопрос ${B}`, "меню", `вопрос ${A}`, `вопрос ${A}`, "меню", "итоги"], 2), 60000);

  it("просроченная тема без балла не открывает следующую и не держит завершение", () =>
    same({
      flow, limits: { [A]: LIMIT },
      flowPolicy: { sectionUnlockRules: { [B]: { mode: "after_sections_passed", sectionIds: [A] } }, routerCompletionPolicy: "all_required_passed" },
    }, [[A, ["wait"]]], ["cp-before", "меню", ...topicRun(A, 1), "cp-end", "итоги"], 0), 60000);
});

describe("темы подряд", () => {
  const flow = "linear_by_topics" as const;

  it("время вышло в первой теме: дальше страница перед следующей", () =>
    same({ flow, limits: { [A]: LIMIT } }, [[A, ["right", "wait"]], [B, FULL]],
      ["cp-before", pre(A), `вопрос ${A}`, `вопрос ${A}`, pre(B), `вопрос ${B}`, `вопрос ${B}`, post(B), "cp-end", "итоги"], 3), 60000);

  it("время вышло в последней теме: дальше «После теста»", () =>
    same({ flow, limits: { [B]: LIMIT } }, [[A, FULL], [B, ["right", "wait"]]],
      ["cp-before", pre(A), `вопрос ${A}`, `вопрос ${A}`, post(A), "итоги раздела", pre(B), `вопрос ${B}`, `вопрос ${B}`, "cp-end", "итоги"], 3), 60000);

  it("обзор и итоги последней темы идут до страниц «После теста»", () =>
    same({ flow, test: { ...review, allowAnswerChange: true } }, [[A, FULL], [B, FULL]],
      ["cp-before", ...[A, B].flatMap((t) => [pre(t), `вопрос ${t}`, `вопрос ${t}`, post(t), "обзор", "итоги раздела"]), "cp-end", "итоги"], 4), 60000);
});

describe("закрывать раздел при выходе: закрывается только пройденный раздел", () => {
  // The limit of the whole test puts every topic under the setting.
  const guarded = { closeSectionOnLeave: true, timeLimitMinutes: 10 };
  const linear = (t: string, tail: string[]) => [pre(t), `вопрос ${t}`, `вопрос ${t}`, post(t), ...tail];
  const plan: Plan = [[A, FULL], [B, FULL]];

  it("темы подряд, итоги раздела", () =>
    same({ flow: "linear_by_topics", test: guarded }, plan,
      ["cp-before", ...linear(A, ["итоги раздела"]), ...linear(B, []), "cp-end", "итоги"], 4), 60000);

  it("темы подряд, без итогов раздела", () =>
    same({ flow: "linear_by_topics", test: { ...guarded, showSectionResults: false } }, plan,
      ["cp-before", ...linear(A, []), ...linear(B, []), "cp-end", "итоги"], 4), 60000);

  it("темы подряд, обзор после страниц темы", () =>
    same({ flow: "linear_by_topics", test: { ...guarded, ...review, allowAnswerChange: true } }, plan,
      ["cp-before", ...linear(A, ["обзор", "итоги раздела"]), ...linear(B, ["обзор", "итоги раздела"]), "cp-end", "итоги"], 4), 60000);

  it("меню разделов, обзор после страниц темы", () =>
    same({ flow: "router_by_topics", test: { ...guarded, ...review, allowAnswerChange: true } }, plan,
      ["cp-before", "меню", ...linear(A, ["обзор", "итоги раздела", "меню"]), ...linear(B, ["обзор", "итоги раздела", "меню"]), "cp-end", "итоги"], 4), 60000);

  it.each(["linear_by_topics", "router_by_topics"] as const)("%s: из обзора после страниц темы пропущенный вопрос ещё можно решить", async (flow) => {
    db.data = standardFixture({ flow, test: { ...guarded, ...review } });
    await startWeb();
    let at = await changed(webScreen, "");
    while (at !== "обзор") {
      expect(at).not.toMatch(/застрял|итоги/);
      if (at === "меню") await web.pick(A);
      else if (at.startsWith("topic-")) await web.step("skip");
      else await web.next(at);
      at = await changed(webScreen, at);
    }
    await act(async () => { await settle(300); });
    await press("review-back");
    expect(await changed(webScreen, "обзор")).toMatch(/^topic-a-/);
    expect(db.attempt.sectionTimerJson.gate).toEqual({ open: A, closed: [] });
  }, 60000);

  it("меню разделов", () =>
    same({ flow: "router_by_topics", test: guarded }, plan,
      ["cp-before", "меню", ...linear(A, ["итоги раздела", "меню"]), ...linear(B, ["итоги раздела", "меню"]), "cp-end", "итоги"], 4), 60000);

  it.each([["в разделе A", `вопрос ${A}`], ["на странице перед разделом B", pre(B)]])("темы подряд, перезагрузка %s: раздел B пройден целиком", async (_name, stop) => {
    db.data = standardFixture({ flow: "linear_by_topics", test: guarded });
    await startWeb();
    const seen: string[] = [];
    let at = await changed(webScreen, "");
    let reloaded = false;
    while (at !== "итоги" && !at.startsWith("застрял")) {
      const name = at.replace(/^(topic-\w)-\d+$/, "вопрос $1");
      if (!reloaded && name === stop) {
        await act(async () => { await settle(300); });
        cleanup();
        vi.restoreAllMocks();
        await mountWeb("resume");
        reloaded = true;
        at = await changed(webScreen, stop === pre(B) ? "" : at);
        continue;
      }
      if (reloaded) seen.push(name);
      if (at.startsWith("topic-")) await web.step("right");
      else await web.next(at);
      at = await changed(webScreen, at);
    }
    expect(seen).toEqual([...linear(B, []), "cp-end"]);
    expect(Object.keys(db.attempt.answersJson).filter((id) => id.startsWith(B))).toHaveLength(2);
  }, 60000);
});

describe("веб: время раздела вне его вопросов и перезагрузка", () => {
  const flow = "router_by_topics" as const;
  const go = (from: string, patience?: number) => changed(webScreen, from, patience);
  const pass = (ms: number) => act(async () => { await settle(ms); });
  /** Starts the test and enters topic A. */
  async function enterA(o: Partial<Parameters<typeof standardFixture>[0]>) {
    db.data = standardFixture({ flow, ...o });
    await startWeb();
    expect(await go("")).toBe("cp-before");
    await press("next");
    expect(await go("cp-before")).toBe("меню");
    await web.pick(A);
    expect(await go("меню")).toBe(pre(A));
    await press("next");
    expect(await go(pre(A))).toMatch(A);
  }
  async function reload() {
    cleanup();
    vi.restoreAllMocks();
    await mountWeb("resume");
  }

  it("на странице после темы, итогах раздела и в меню время стоит", async () => {
    await enterA({ limits: { [A]: 0.03 } }); // 1.8 s
    await web.step("right");
    await web.step("right");
    for (const name of [post(A), "итоги раздела", "меню"]) {
      await go("нет", 2500);
      expect(webScreen()).toBe(name);
      await pass(2600);
      expect(webScreen()).toBe(name);
      if (name !== "меню") { await web.next(name); await go(name); }
    }
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Время темы истекло" }));
  }, 60000);

  it("обзор: время идёт, открытое окно подтверждения закрывается, страница темы не повторяется", async () => {
    await enterA({ limits: { [A]: LIMIT }, test: review });
    await web.step("skip");
    await go("нет");
    const last = webScreen();
    await web.step("skip");
    expect(await go(last)).toBe(post(A));
    await press("next");
    expect(await go(post(A))).toBe("обзор");
    await press("finish-review");
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(await go("обзор", PATIENCE)).toBe("итоги раздела");
    expect(screen.queryByRole("dialog")).toBeNull();
    await press("section-results");
    expect(await go("итоги раздела")).toBe("меню");
  }, 60000);

  it("сигнал о конце времени, пришедший уже в меню или в другой теме, ничего не меняет", async () => {
    await enterA({ limits: { [A]: 5 } });
    await web.step("right");
    await go("нет");
    const last = webScreen();
    await web.step("right");
    expect(await go(last)).toBe(post(A));
    await press("next");
    expect(await go(post(A))).toBe("итоги раздела");
    await press("section-results");
    expect(await go("итоги раздела")).toBe("меню");
    await act(async () => { expire(A, "time"); });
    await pass(300);
    expect(webScreen()).toBe("меню");
    await web.pick(B);
    expect(await go("меню")).toBe(pre(B));
    await press("next");
    const at = await go(pre(B));
    expect(at).toMatch(B);
    await act(async () => { expire(A, "time"); });
    await pass(300);
    expect(webScreen()).toBe(at);
    expect(db.attempt.finishedAt ?? null).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();
  }, 60000);

  it("пока итоги раздела считаются, вопрос темы на экран не возвращается", async () => {
    resultDelay = 600;
    try {
      await enterA({ limits: { [A]: LIMIT }, test: review });
      await web.step("skip");
      await go("нет");
      const last = webScreen();
      await web.step("skip");
      expect(await go(last)).toBe(post(A));
      await press("next");
      expect(await go(post(A))).toBe("обзор");
      expect(await go("обзор", PATIENCE)).toBe("итоги раздела"); // the time ran out
      await press("section-results");
      await go("итоги раздела");
      await web.pick(B);
      expect(await go("меню")).toBe(pre(B));
      await press("next");
      const first = await go(pre(B));
      await web.step("right");
      const second = await go(first);
      await web.step("right");
      expect(await go(second)).toBe(post(B));
      await press("next");
      await press("next"); // an impatient second click changes nothing
      expect(await go(post(B))).toBe("итоги раздела");
    } finally {
      resultDelay = 0;
    }
  }, 60000);

  it("«Назад» со страницы после темы: к вопросу, а после конца времени назад не пускает", async () => {
    await enterA({ limits: { [A]: LIMIT }, test: review });
    await web.step("right");
    await go("нет");
    const last = webScreen();
    await web.step("right");
    expect(await go(last)).toBe(post(A));
    await press("back");
    expect(await go(post(A))).toBe(last);
    expect(await go(last, PATIENCE)).toBe(post(A));
    expect(screen.queryByTestId("back")).toBeNull();
  }, 60000);

  it.each([[false, post(A)], [true, "меню"]])("перезагрузка внутри темы, закрытие при выходе: %s", async (closeSectionOnLeave, after) => {
    await enterA({ limits: { [A]: closeSectionOnLeave ? 5 : LIMIT }, test: { closeSectionOnLeave } });
    await web.step("right");
    await pass(300);
    if (!closeSectionOnLeave) await pass(400);
    await reload();
    const at = await go("");
    expect(at.startsWith(A) ? await go(at, PATIENCE) : at).toBe(after);
    expect(db.attempt.finishedAt ?? null).toBeNull();
  }, 60000);

  it("попытка из тупика: просроченная тема «В процессе» закрывается, попытка сдаётся", async () => {
    await enterA({ limits: { [A]: LIMIT }, pages: ZONE_PAGES });
    await web.step("right");
    await pass(LIMIT * 60_000 + 500);
    await settle(300); // the last save of the page is on its way
    // What the page used to leave behind: the menu with topic A begun and its time gone.
    cleanup();
    vi.restoreAllMocks();
    db.attempt.variantJson.routerState = { topicStates: { [A]: "inProgress", [B]: "completed" }, committed: { [B]: true }, current: null };
    await mountWeb("resume");
    expect(await go("")).toBe("меню");
    await pass(600);
    expect(screen.getByTestId("content").querySelector(`[data-action="router-select:${A}"]`)).toBeNull();
    await press("next");
    expect(await go("меню")).toBe("cp-end");
    await press("next");
    expect(await go("cp-end")).toBe("итоги");
    expect(db.attempt.resultJson.totalEarnedPoints).toBe(1);
  }, 60000);
});

describe("перезагрузка до первого вопроса: веб возобновляется там же, где пакет", () => {
  const INTRO = [
    page("cp-before", "before", "info", null, "До теста", -2),
    page("cp-before-2", "before", "info", null, "До теста, вторая", -1),
    ...ZONE_PAGES.filter((p) => p.id !== "cp-before"),
    ...[A, B].map((t) => page(`cp-pre2-${t}`, "before_topic", "info", t, `Перед ${t}, вторая`, 1)),
  ];
  const pre2 = (t: string) => `cp-pre2-${t}`;
  const go = (from: string, patience?: number) => changed(webScreen, from, patience);

  /** Steps to a screen, one word each: a topic is picked in the menu, anything else is «Далее». */
  async function advance(host: Host, path: string[]) {
    let at = await changed(host.read, "");
    for (const target of path) {
      expect(at.replace(/-\d+$/, "")).toBe(target.replace(/-\d+$/, ""));
      if (target === path[path.length - 1]) break;
      if (at === "меню") await host.pick(A);
      else await host.next(at);
      at = await changed(host.read, at);
    }
  }
  const topic = (at: string) => at.replace(/^(topic-\w)-\d+$/, "вопрос $1");
  /** What is seen from the resumed screen to the first question. */
  async function onwards(host: Host) {
    const seen: string[] = [];
    let at = await changed(host.read, "");
    for (let i = 0; i < 10; i++) {
      seen.push(topic(at));
      if (at.startsWith("topic-") || at.startsWith("застрял")) break;
      if (at === "меню") await host.pick(A);
      else await host.next(at);
      at = await changed(host.read, at);
    }
    return seen;
  }
  async function reloadWeb() {
    await act(async () => { await settle(200); });
    cleanup();
    vi.restoreAllMocks();
    await mountWeb("resume");
  }

  const LINEAR = ["cp-before", "cp-before-2", pre(A), pre2(A), `вопрос ${A}`];
  const MENU = ["cp-before", "cp-before-2", "меню", pre(A), pre2(A), `вопрос ${A}`];
  it.each([
    ["темы подряд", "linear_by_topics" as const, LINEAR, 0, 0],
    ["темы подряд", "linear_by_topics" as const, LINEAR, 1, 1],
    ["темы подряд", "linear_by_topics" as const, LINEAR, 2, 2],
    ["темы подряд", "linear_by_topics" as const, LINEAR, 3, 3],
    ["меню", "router_by_topics" as const, MENU, 0, 2],
    ["меню", "router_by_topics" as const, MENU, 1, 2],
    ["меню", "router_by_topics" as const, MENU, 2, 2],
    ["меню", "router_by_topics" as const, MENU, 3, 3],
    ["меню", "router_by_topics" as const, MENU, 4, 4],
  ])("%s (%s), экран %#", async (_name, flow, path, left, resumed) => {
    db.data = standardFixture({ flow, pages: INTRO });
    await startWeb();
    await advance(web, path.slice(0, left + 1));
    await reloadWeb();
    const onPage = await onwards(web);
    cleanup();
    vi.restoreAllMocks();

    const zip = await JSZip.loadAsync(await generateScormPackage(structuredClone(db.data) as never));
    vi.unstubAllGlobals();
    const store: Record<string, string> = {};
    const first = await openSco(zip, store, { bundle, windows, errors });
    await click(first, "[data-action=start-test]");
    await advance(pack(first), path.slice(0, left + 1));
    first.dispatchEvent(new first.Event("beforeunload"));
    const second = await openSco(zip, store, { bundle, windows, errors });
    const resume = second.document.querySelector("[data-action=resume]");
    if (resume) await click(second, "[data-action=resume]");
    const inSco = await onwards(pack(second));

    expect(inSco, "пакет").toEqual(path.slice(resumed));
    expect(onPage, "веб").toEqual(path.slice(resumed));
  }, 60000);

  it("темы подряд: перезагрузка на странице перед второй темой, ответы первой целы", async () => {
    db.data = standardFixture({ flow: "linear_by_topics", test: { showSectionResults: false } });
    await startWeb();
    let at = await go("");
    while (at !== pre(B)) {
      if (at.startsWith("topic-")) await web.step("right");
      else await web.next(at);
      at = await go(at);
      expect(at).not.toMatch(/застрял/);
    }
    await reloadWeb();
    expect(await go("")).toBe(pre(B));
    await press("next");
    expect(await go(pre(B))).toMatch(B);
    expect(Object.keys(db.attempt.answersJson)).toHaveLength(2);
  }, 60000);

  it("«Назад» с возобновлённой страницы перед темой: меню, тема не начата", async () => {
    db.data = standardFixture({ flow: "router_by_topics" });
    await startWeb();
    await advance(web, ["cp-before", "меню", pre(A)]);
    await reloadWeb();
    expect(await go("")).toBe(pre(A));
    await press("back");
    expect(await go(pre(A))).toBe("меню");
    await reloadWeb();
    expect(await go("")).toBe("меню");
  }, 60000);

  it("после возобновления в меню время темы закрывает её", async () => {
    db.data = standardFixture({ flow: "router_by_topics", limits: { [A]: LIMIT } });
    await startWeb();
    await advance(web, ["cp-before"]);
    await reloadWeb();
    expect(await go("")).toBe("меню");
    await web.pick(A);
    await go("меню");
    await press("next");
    const at = await go(pre(A));
    expect(at).toMatch(A);
    expect(await go(at, PATIENCE)).toBe(post(A));
  }, 60000);

  it("попытка, уже застрявшая на вопросе без выбранной темы: меню, просроченная тема закрывается", async () => {
    db.data = standardFixture({ flow: "router_by_topics", limits: { [A]: LIMIT } });
    await startWeb();
    await advance(web, ["cp-before", "меню", pre(A), `${A}-0`]);
    await act(async () => { await settle(LIMIT * 60_000 + 500); });
    cleanup();
    vi.restoreAllMocks();
    await settle(300); // the last save of the page is on its way
    // What the page used to store: the question of topic A on screen, no topic chosen.
    db.attempt.variantJson.routerState = { topicStates: {}, committed: {}, current: null };
    delete db.attempt.variantJson.contentPageId;
    await mountWeb("resume");
    expect(await go("")).toBe("меню");
    await web.pick(A);
    await go("меню");
    await press("next");
    let at = await go(pre(A));
    if (at.startsWith("topic-")) at = await go(at, PATIENCE);
    expect(at).toBe(post(A));
  }, 60000);

  it("вопрос на экране без выбранной темы: конец времени ведёт дальше, а не в тупик", async () => {
    noContent = true; // without the pages' template there is no menu either
    try {
      db.data = standardFixture({ flow: "router_by_topics", limits: { [A]: LIMIT } });
      await startWeb();
      const at = await go("");
      expect(at).toMatch(A);
      expect(await go(at, PATIENCE)).toMatch(B);
    } finally {
      noContent = false;
    }
  }, 60000);

  it("повторные нажатия «Начать» создают одну попытку", async () => {
    db.data = standardFixture({ flow: "router_by_topics" });
    navigateSpy.mockClear();
    db.attempt = null;
    let starts = 0;
    const first = appFetch;
    vi.stubGlobal("fetch", async (url: string, init?: any) => {
      if (String(url).endsWith("/attempts/start")) { starts++; await settle(150); }
      return first(url, init);
    });
    render(<TakeTestPage />);
    const button = await screen.findByTestId("start");
    for (let i = 0; i < 3; i++) fireEvent.click(button);
    expect(await go("")).toBe("cp-before");
    await act(async () => { await settle(300); });
    expect(starts).toBe(1);
  }, 60000);
});
