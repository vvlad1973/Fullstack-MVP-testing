/**
 * @module pages/learner/__tests__/adaptive-host-parity.test
 * @description One adaptive test, both hosts: the same answers must give the same screens in
 * the same order and the same levels.
 *
 * Nothing between the learner and the rules is faked. The web side is the real page talking to
 * the real `/api/attempts` router over an in-memory attempt; the package side is a real SCORM
 * package run in jsdom. Only the web's three template screens are doubles: they expose which
 * screen was asked for, and the drawing itself is shared code tested elsewhere.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import session from "express-session";
import request from "supertest";
import JSZip from "jszip";

const { navigateSpy, db, storageMock } = vi.hoisted(() => {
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
    getAdaptiveTopicSettingsByTest: async () => copy(db.data.adaptiveSettings.topicSettings),
    getAdaptiveLevelsByTest: async () => copy(db.data.adaptiveSettings.levels),
    getContentPages: async () => copy(db.data.contentPages),
    getDeliveryCounts: async () => new Map(),
    recordDeliveries: async () => undefined,
  };
  // Whatever else the routes read is empty in this test.
  const storageMock = new Proxy(storage, { get: (t, key: string) => t[key] ?? (async () => []) });
  return { navigateSpy: vi.fn(), db, storageMock };
});

vi.mock("../../../../../server/storage", () => ({ storage: storageMock }));
vi.mock("../../../../../server/db", () => ({ db: {} }));
vi.mock("wouter", () => ({
  useParams: () => ({ testId: "adaptive-sections-run" }),
  useLocation: () => ["/learner/test/adaptive-sections-run", navigateSpy],
}));
vi.mock("@skillum/ui-kit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skillum/ui-kit")>()),
  useToast: () => ({ push: vi.fn(), dismiss: vi.fn(), clear: vi.fn() }),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "u1", magicScope: null } }) }));
vi.mock("@/features/learner/attempt-report", () => ({ downloadAttemptReport: vi.fn() }));
vi.mock("@/components/template-screen", () => ({
  TemplateScreen: (props: any) => props.context?.transition ? (
    <div data-testid="transition">{props.context.transition.title}</div>
  ) : (
    <button data-testid="start" onClick={() => props.onAction?.("start-test")}>start</button>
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
      <button data-testid="next" disabled={!!props.nextDisabled} onClick={props.onNext}>next</button>
    </div>
  ),
}));
vi.mock("../template-question-screen", () => ({
  TemplateQuestionScreen: (props: any) => (
    <div data-testid="question" data-question={props.question.id}>
      <button data-testid="right" onClick={() => props.onAnswer(0)}>right</button>
      <button data-testid="wrong" onClick={() => props.onAnswer(1)}>wrong</button>
      <button data-testid="q-next" onClick={() => props.onNavAction("answer-next")}>next</button>
    </div>
  ),
}));

import { QUESTION_NAV_ACTIONS } from "@shared/template/question-nav";
import attemptsRouter from "../../../../../server/routes/attempts";
import { generateScormPackage } from "../../../../../server/scorm-exporter";
import {
  A, B, FLOWS, click, fixture, openSco, page, settle, sharedRuntimeBundle, type FixtureOptions,
} from "../../../../../tests/helpers/adaptive-package";
import { screenTemplatesBody } from "./screen-templates-mock";
import TakeTestPage from "../take-test";

const app = express();
app.use(express.json());
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req: any, _res, next) => { req.session.userId = "u1"; next(); });
app.use("/api", attemptsRouter);

/** The page's requests go to the real router; the screens it cannot draw here get a stub. */
async function appFetch(input: string, init?: any) {
  const url = String(input);
  if (url === "/api/learner/tests") {
    const t = db.data.test;
    return reply(200, [{ ...t, sections: db.data.sections, inProgressAttemptId: null, completedAttempts: 0 }]);
  }
  if (url.includes("/screen-templates")) return reply(200, screenTemplatesBody(url, () => ({ layout: "<div></div>", design: {} })));
  const res = init?.method === "POST"
    ? await request(app).post(url).send(init.body ? JSON.parse(init.body) : {})
    : await request(app).get(url);
  return reply(res.status, res.body);
}
const reply = (status: number, body: unknown) => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
});

/** How the learner answers a topic, by the difficulty band of the question asked. */
type Strategy = (difficulty: number) => boolean;
const top: Strategy = () => true;
const middle: Strategy = (d) => d < 67;
const bottom: Strategy = (d) => d < 34;
const none: Strategy = () => false;
const BAND = (id: string) => {
  const difficulty = Number(id.split("-").pop());
  return difficulty < 34 ? "низкий" : difficulty < 67 ? "средний" : "высокий";
};
const difficultyOf = (id: string) => Number(id.split("-").pop());
const topicOf = (id: string) => id.replace(/-\d+$/, "");

interface Run { screens: string[]; levels: Array<string | null> }

async function onWeb(plan: Array<[string, Strategy]>): Promise<Run> {
  navigateSpy.mockClear();
  db.attempt = null;
  vi.stubGlobal("fetch", appFetch);
  render(<TakeTestPage />);
  fireEvent.click(await screen.findByTestId("start"));
  const strategy = Object.fromEntries(plan);
  const queue = plan.map(([topic]) => topic);
  const screens: string[] = [];
  let step: HTMLElement | null = null;
  for (let i = 0; i < 60; i++) {
    const mark = () => {
      const content = screen.queryByTestId("content");
      const question = screen.queryByTestId("question");
      const change = screen.queryByTestId("transition");
      return navigateSpy.mock.calls.length ? "results"
        : change ? `t:${change.textContent}`
        : question ? `q:${question.dataset.question}`
        : content ? `page:${content.dataset.page}:${content.innerHTML.length}` : "";
    };
    const before: string = step?.dataset.mark ?? "";
    await waitFor(
      () => { expect(mark()).not.toBe(""); expect(mark()).not.toBe(before); }, { timeout: 5000 },
    );
    step = document.createElement("i");
    step.dataset.mark = mark();
    if (navigateSpy.mock.calls.length) { screens.push("итоги"); break; }
    // The level-change screen leaves by itself.
    const change = screen.queryByTestId("transition");
    if (change) { screens.push(change.textContent!); continue; }
    const question = screen.queryByTestId("question");
    if (question) {
      const id = question.dataset.question!;
      screens.push(`${topicOf(id)}: ${BAND(id)}`);
      fireEvent.click(screen.getByTestId(strategy[topicOf(id)](difficultyOf(id)) ? "right" : "wrong"));
      fireEvent.click(screen.getByTestId("q-next"));
      continue;
    }
    const content = screen.getByTestId("content");
    screens.push(content.dataset.page!);
    const card = content.dataset.page === "cp-router" && queue.length
      ? content.querySelector(`[data-action="router-select:${queue.shift()}"]`)
      : null;
    fireEvent.click(card ?? screen.getByTestId("next"));
  }
  cleanup();
  return { screens, levels: db.attempt.resultJson.topicResults.map((t: any) => t.achievedLevelName ?? null) };
}

let bundle = "";
const windows: any[] = [];
const errors: string[] = [];

async function inPackage(plan: Array<[string, Strategy]>): Promise<Run> {
  const zip = await JSZip.loadAsync(await generateScormPackage(structuredClone(db.data) as never));
  vi.unstubAllGlobals();
  const w = await openSco(zip, {}, { bundle, windows, errors });
  const strategy = Object.fromEntries(plan);
  const queue = plan.map(([topic]) => topic);
  await click(w, "[data-action=start-test]");
  const screens: string[] = [];
  for (let i = 0; i < 60; i++) {
    if (w.document.querySelector(".tb-adaptive-hero")) { screens.push("итоги"); break; }
    const change = w.document.querySelector(".tb-transition-icon");
    if (change) {
      screens.push(w.document.querySelector(".tb-scene__hero").textContent.trim());
      await click(w, "[data-action=continue]");
      continue;
    }
    const run = w.state.adaptiveState;
    if (run && !run.isFinished) {
      const id = run.currentQuestionId as string;
      screens.push(`${topicOf(id)}: ${BAND(id)}`);
      await click(w, `[data-action='select:${strategy[topicOf(id)](difficultyOf(id)) ? 0 : 1}']`);
      await click(w, "[data-action=answer-submit]");
      await click(w, "[data-action=answer-next]");
      continue;
    }
    screens.push(w.currentPageItem().page.id);
    const card = w.document.querySelector(".router-hub") && queue.length ? queue.shift() : null;
    const done = card
      ? await click(w, `[data-action="router-select:${card}"]`)
      : await click(w, "[data-action=section-intro-continue], [data-nav=next]");
    expect(done).toBe(true);
    await settle(10);
  }
  return {
    screens,
    levels: w.state.adaptiveState.result.topicResults.map((t: any) => t.achievedLevelName ?? null),
  };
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
  for (const w of windows.splice(0)) w.close();
  vi.unstubAllGlobals();
  expect(errors.splice(0)).toEqual([]);
});

const PAGES = [
  page("before", "before", "info", null, "До теста"),
  page("intro-a", "before_topic", "intro", A, "Введение А"),
  page("after-a", "after_topic", "info", A, "После А"),
  page("intro-b", "before_topic", "info", B, "Перед Б"),
  page("after-b", "after_topic", "info", B, "После Б"),
  page("end", "after", "info", null, "До итогов", 0),
  page("results", "after", "results", null, "Итоги", 1),
];

const PLANS: Array<[string, Array<[string, Strategy]>, Array<string | null>]> = [
  ["верхний уровень и ни одного", [[A, top], [B, none]], ["Продвинутый", null]],
  ["средний и базовый", [[A, middle], [B, bottom]], ["Средний", "Базовый"]],
  ["ни одного уровня", [[A, none], [B, none]], [null, null]],
];

describe.each(FLOWS)("одинаковый проход в вебе и в пакете, %s", (flow) => {
  const load = (o: Partial<FixtureOptions> = {}) => { db.data = fixture({ flow, ...o }); };

  it.each(PLANS)("%s", async (_name, plan, levels) => {
    load({ pages: PAGES });
    const web = await onWeb(plan);
    const pack = await inPackage(plan);
    expect(web.screens).toEqual(pack.screens);
    expect(web.levels).toEqual(levels);
    expect(pack.levels).toEqual(levels);
    // The comparison is not of two empty runs: every page was there.
    for (const id of ["before", "intro-a", "after-a", "intro-b", "after-b", "end"]) expect(web.screens).toContain(id);
  }, 60000);

  it("уровень показывается: экран смены уровня только внутри темы", async () => {
    load({ pages: PAGES, test: { showDifficultyLevel: true } });
    const web = await onWeb([[A, top], [B, none]]);
    const pack = await inPackage([[A, top], [B, none]]);
    expect(web.screens).toEqual(pack.screens);
    expect(web.screens.filter((s) => /Сложность|Уровень/.test(s))).toEqual(["Сложность повышена", "Сложность понижена"]);
  }, 60000);

  it("тест без единой страницы автора", async () => {
    load();
    const web = await onWeb([[A, top], [B, top]]);
    const pack = await inPackage([[A, top], [B, top]]);
    expect(web.screens).toEqual(pack.screens);
    expect(web.levels).toEqual(pack.levels);
  }, 60000);
});

it("меню: темы в порядке участника", async () => {
  db.data = fixture({ flow: "router_by_topics", pages: PAGES });
  const plan: Array<[string, Strategy]> = [[B, top], [A, middle]];
  const web = await onWeb(plan);
  const pack = await inPackage(plan);
  expect(web.screens).toEqual(pack.screens);
  expect(web.screens.indexOf("intro-b")).toBeLessThan(web.screens.indexOf("intro-a"));
  expect(web.levels).toEqual(["Средний", "Продвинутый"]);
  expect(pack.levels).toEqual(web.levels);
}, 60000);

it("the question double uses the real action name", () => {
  expect(QUESTION_NAV_ACTIONS.next).toBe("answer-next");
});
