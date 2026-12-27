/**
 * @module pages/learner/__tests__/take-test-adaptive.test
 * @description The adaptive run on the web: the sections menu, the author's pages around the
 * topics and resuming (PRD-4, 4.6 and 4.7).
 *
 * The server owns the ladder and says which topic runs, so the server here is a small double:
 * every topic has ONE question, and answering it closes the topic. What is under test is the
 * order of screens the host builds out of those answers. The three template screens are
 * replaced by doubles that expose what they were given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { navigateSpy, toastSpy, authState } = vi.hoisted(() => ({
  navigateSpy: vi.fn(),
  toastSpy: vi.fn(),
  authState: { user: { id: "u1", magicScope: null } as Record<string, unknown> | null },
}));

vi.mock("wouter", () => ({
  useParams: () => ({ testId: "test-1" }),
  useLocation: () => ["/learner/test/test-1", navigateSpy],
}));
vi.mock("@skillum/ui-kit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skillum/ui-kit")>()),
  useToast: () => ({ push: toastSpy, dismiss: vi.fn(), clear: vi.fn() }),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => authState }));
vi.mock("@/features/learner/attempt-report", () => ({ downloadAttemptReport: vi.fn() }));
vi.mock("@/components/template-screen", () => ({
  TemplateScreen: (props: any) => (
    <div data-testid={props.context?.transition ? "transition" : "start"} data-cooldown={String(!!props.context?.state?.cooldown)}>
      <div data-testid="resume-note">{props.context?.state?.resumeNote ?? ""}</div>
      <button data-testid="ts-start" onClick={() => props.onAction?.("start-test")}>start</button>
      <button data-testid="ts-resume" onClick={() => props.onAction?.("resume")}>resume</button>
    </div>
  ),
}));
vi.mock("../template-content-screen", () => ({
  TemplateContentScreen: (props: any) => (
    <div data-testid="content" data-page={props.page.id}>
      <div data-testid="cs-body" dangerouslySetInnerHTML={{ __html: props.bodyHtml ?? "" }} />
      <div data-testid="cs-intro">{JSON.stringify(props.extraContext?.sectionIntro ?? null)}</div>
      <button data-testid="cs-next" disabled={!!props.nextDisabled} onClick={props.onNext}>{props.nextLabel ?? "Далее"}</button>
      {props.onBack ? <button data-testid="cs-back" onClick={props.onBack}>Назад</button> : null}
      {["t1", "t2"].map((id) => (
        <button key={id} data-testid={`pick-${id}`} onClick={() => props.onBodyAction?.(`router-select:${id}`)}>{id}</button>
      ))}
    </div>
  ),
}));
vi.mock("../template-question-screen", () => ({
  TemplateQuestionScreen: (props: any) => (
    <div data-testid="question" data-question={props.question.id} data-counter={props.counterLabel} data-order={JSON.stringify(props.shuffleMapping)} data-verdict={String(!!props.feedbackHtml)}>
      <button data-testid="q-answer" onClick={() => props.onAnswer(0)}>answer</button>
      <button data-testid="q-next" onClick={() => props.onNavAction("nav-next")}>next</button>
      <button data-testid="q-submit" onClick={() => props.onNavAction("nav-submit")}>accept</button>
    </div>
  ),
}));
vi.mock("@shared/template/question-nav", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/template/question-nav")>()),
  QUESTION_NAV_ACTIONS: { submit: "nav-submit", next: "nav-next" },
}));

import { screenTemplatesBody } from "./screen-templates-mock";
import TakeTestPage from "../take-test";

const res = (body: unknown, status = 200) => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
});

const page = (id: string, position: string, topicId: string | null, kind = "content", sortOrder = 0, extra = {}) => ({
  id, kind, type: kind, topicId, position, sortOrder, mode: null, templateKey: "x",
  valuesJson: {}, settingsJson: null, autoAdvance: false, autoAdvanceDelayMs: null, ...extra,
});
const HUB = page("hub", "before", null, "router");
const RESULTS = page("results", "after", null, "results", 1);
const ALL_PAGES = [
  page("before", "before", null), HUB,
  page("intro-1", "before_topic", "t1", "intro"), page("after-1", "after_topic", "t1"),
  page("intro-2", "before_topic", "t2", "intro"), page("after-2", "after_topic", "t2"),
  page("end", "after", null), RESULTS, page("post", "after", null, "content", 2),
];

interface Options {
  hub?: boolean;
  pages?: any[];
  timeLimitMinutes?: number | null;
  showCorrectAnswers?: boolean;
  showDifficultyLevel?: boolean;
  resume?: Record<string, unknown> | null;
  policy?: Record<string, unknown>;
}

/** The server double: one question per topic, answering it closes the topic. */
function server(options: Options = {}) {
  const hubRun = options.hub !== false;
  const pages = options.pages ?? (hubRun ? ALL_PAGES : ALL_PAGES.filter((p) => p !== HUB));
  const ids = ["t1", "t2"];
  const states: Record<string, string> = { t1: "notStarted", t2: "notStarted" };
  let current: string | null = hubRun ? null : "t1";
  const calls: Array<{ url: string; body: any }> = [];
  const overrides: Record<string, () => any> = {};
  /** Requests the network keeps back, by a part of the address. */
  const held: Record<string, Promise<void>> = {};

  const question = (topicId: string) => ({
    id: `q-${topicId}`, topicId, topicName: topicId === "t1" ? "О компании" : "Финансы",
    sectionTimeLimitMinutes: null, levelName: "Средний", questionNumber: 1, totalInLevel: 1,
    question: { id: `q-${topicId}`, type: "single", prompt: "?", dataJson: { options: ["A", "B", "C", "D"] } },
  });
  const hub = () => ({
    topicStates: { ...states },
    sectionResults: Object.fromEntries(ids.filter((id) => states[id] === "completed").map((id) => [id, { passed: true }])),
    currentTopicId: current,
  });
  const structure = {
    flowMode: hubRun ? "router_by_topics" : "linear_by_topics",
    contentPages: pages,
    ...(hubRun ? { routerPolicy: { completionPolicy: "all_required_completed", sectionUnlockRules: {}, ...options.policy } } : {}),
    topics: [
      { topicId: "t1", topicName: "О компании", required: true, timeLimitMinutes: null },
      { topicId: "t2", topicName: "Финансы", required: true, timeLimitMinutes: 10 },
    ],
  };
  const common = {
    testTitle: "Адаптивный", showDifficultyLevel: options.showDifficultyLevel ?? false,
    showCorrectAnswers: options.showCorrectAnswers ?? false,
    timeLimitMinutes: options.timeLimitMinutes ?? null, totalTopics: 2, ...structure,
  };
  const close = () => {
    states[current!] = "completed";
    const from = current!;
    current = hubRun ? null : from === "t1" ? "t2" : null;
    const isFinished = !hubRun && current === null;
    return {
      nextQuestion: current ? question(current) : null, levelTransition: null,
      topicTransition: current ? { fromTopic: from, toTopic: current } : null, isFinished,
      result: isFinished ? {} : null, hub: hub(),
    };
  };

  const fn = vi.fn(async (input: string, init?: any) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    for (const [key, wait] of Object.entries(held)) if (url.includes(key)) await wait;
    for (const [key, answer] of Object.entries(overrides)) if (url.includes(key)) return answer();
    if (url === "/api/learner/tests") {
      return res([{
        id: "test-1", title: "Адаптивный", description: "", mode: "adaptive",
        sections: [{ drawCount: 1 }, { drawCount: 1 }], overallPassRuleJson: { type: "percent", value: 60 },
        inProgressAttemptId: options.resume ? "a1" : null, completedAttempts: 0, maxAttempts: 3,
        timeLimitMinutes: options.timeLimitMinutes ?? null, resumeIndex: 0, resumeTotal: 0,
      }]);
    }
    if (url.includes("/screen-templates")) {
      return res(screenTemplatesBody(url, () => (
        { layout: "<div></div>", theme: { background: "#fff", foreground: "#111" }, cssVars: {}, design: {} })));
    }
    if (url.includes("/start-adaptive")) {
      return res({ attemptId: "a1", ...common, currentQuestion: current ? question(current) : null, hub: hub() }, 201);
    }
    if (url.includes("/resume")) {
      if (!options.resume) return res({ hasInProgress: false });
      const { states: saved, current: at, ...rest } = options.resume as any;
      if (saved) Object.assign(states, saved);
      if (at !== undefined) current = at;
      return res({
        hasInProgress: true, serverNow: "2026-12-27T10:00:00.000Z",
        attempt: { id: "a1", mode: "adaptive", ...common, timerStartedAt: null, ...rest.attempt },
        currentQuestion: current ? question(current) : null, hub: hub(),
        ...(rest.closedByTerm ? { closedByTerm: rest.closedByTerm } : {}),
      });
    }
    if (url.includes("/select-topic-adaptive")) {
      current = body.topicId;
      states[body.topicId] = "inProgress";
      return res({ currentQuestion: question(body.topicId), hub: hub() });
    }
    if (url.includes("/answer-adaptive")) return res({ isCorrect: true, ...close() });
    if (url.includes("/expire-topic-adaptive")) return res(close());
    if (url.includes("/finish-adaptive")) return res({ result: {} });
    if (url.includes("/timer-start")) {
      return res({ timerStartedAt: "2026-12-27T10:00:00.000Z", serverNow: "2026-12-27T10:00:00.000Z" });
    }
    return res({});
  });
  vi.stubGlobal("fetch", fn);
  /** Keeps the answers to `part` back until the returned function is called. */
  const hold = (part: string) => {
    let release!: () => void;
    held[part] = new Promise((resolve) => { release = resolve; });
    return () => act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
  };
  return { calls, overrides, question, hold, sent: (part: string) => calls.filter((c) => c.url.includes(part)) };
}

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const onPage = (id: string) => waitFor(() => expect(screen.getByTestId("content").dataset.page).toBe(id));
const onQuestion = (id: string) => waitFor(() => expect(screen.getByTestId("question").dataset.question).toBe(id));
const start = async () => { render(<TakeTestPage />); fireEvent.click(await screen.findByTestId("ts-start")); };
const resume = async () => { render(<TakeTestPage />); fireEvent.click(await screen.findByTestId("ts-resume")); };
const answer = () => { click("q-answer"); click("q-next"); };
const card = (id: string) => screen.getByTestId("cs-body").querySelector(`[data-topic-id="${id}"]`)!;

beforeEach(() => {
  navigateSpy.mockClear();
  toastSpy.mockClear();
  localStorage.clear();
  authState.user = { id: "u1", magicScope: null };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("adaptive run with a sections menu", () => {
  it("walks the whole structure: pages, menu, topics, finish, results", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    expect(screen.getByTestId("cs-next")).toBeDisabled();
    expect(card("t1").textContent).not.toMatch(/вопрос/);
    expect(card("t2").textContent).toContain("10 мин");

    click("pick-t1");
    await onPage("intro-1");
    expect(s.sent("select-topic-adaptive")).toHaveLength(0);
    click("cs-next");
    await onQuestion("q-t1");
    answer();
    await onPage("after-1");
    click("cs-next");
    await onPage("hub");
    expect(card("t1").textContent).toContain("Завершена");

    click("pick-t2");
    await onPage("intro-2");
    click("cs-next");
    await onQuestion("q-t2");
    answer();
    await onPage("after-2");
    click("cs-next");
    await onPage("hub");
    expect(screen.getByTestId("cs-next")).toBeEnabled();
    click("cs-next");
    await onPage("end");
    expect(s.sent("finish-adaptive")).toHaveLength(0);
    click("cs-next");
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    expect(s.sent("finish-adaptive").map((c) => c.body)).toEqual([{ fromHub: true }]);
    expect(navigateSpy).toHaveBeenCalledTimes(1);
  });

  it("works without a single author page", async () => {
    server({ pages: [HUB, RESULTS] });
    await start();
    await onPage("hub");
    click("pick-t2");
    await onQuestion("q-t2");
    answer();
    await onPage("hub");
  });

  it("goes back from the topic intro to the menu, and the topic stays not started", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    click("pick-t1");
    await onPage("intro-1");
    click("cs-back");
    await onPage("hub");
    expect(s.sent("select-topic-adaptive")).toHaveLength(0);
    expect(card("t1").textContent).toContain("Не начата");
  });

  it("states no question count on the topic intro", async () => {
    server({ pages: [HUB, page("intro-2", "before_topic", "t2", "intro")] });
    await start();
    await onPage("hub");
    click("pick-t2");
    await onPage("intro-2");
    const intro = JSON.parse(screen.getByTestId("cs-intro").textContent!);
    expect(intro).toMatchObject({ topicName: "Финансы", questionCountLabel: "", eyebrow: "Раздел 2 из 2", hasTimeLimit: true });
  });

  it("opens the topic once however many times the button is pressed", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    click("pick-t1");
    await onPage("intro-1");
    click("cs-next");
    click("cs-next");
    await onQuestion("q-t1");
    expect(s.sent("select-topic-adaptive")).toHaveLength(1);
  });

  it("takes the refused topic back to a refreshed menu", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    s.overrides["select-topic-adaptive"] = () => res({
      code: "topic_closed",
      hub: { topicStates: { t1: "completed", t2: "notStarted" }, sectionResults: { t1: { passed: true } }, currentTopicId: null },
    }, 409);
    click("pick-t1");
    await onPage("intro-1");
    click("cs-next");
    await onPage("hub");
    expect(card("t1").textContent).toContain("Завершена");
  });

  it("keeps the page when the topic could not be opened, so it can be tried again", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    s.overrides["select-topic-adaptive"] = () => { throw new Error("offline"); };
    click("pick-t1");
    await onPage("intro-1");
    click("cs-next");
    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    expect(screen.getByTestId("content").dataset.page).toBe("intro-1");
    delete s.overrides["select-topic-adaptive"];
    click("cs-next");
    await onQuestion("q-t1");
  });

  it("returns to the menu when the server says the finish is not allowed yet", async () => {
    const s = server({ pages: [HUB, page("end", "after", null)], resume: { states: { t1: "completed", t2: "completed" } } });
    await resume();
    await onPage("hub");
    s.overrides["finish-adaptive"] = () => res({
      code: "not_ready_to_finish",
      hub: { topicStates: { t1: "completed", t2: "notStarted" }, sectionResults: {}, currentTopicId: null },
    }, 409);
    click("cs-next");
    await onPage("end");
    click("cs-next");
    await onPage("hub");
    expect(screen.getByTestId("cs-next")).toBeDisabled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});

describe("adaptive run topic after topic", () => {
  it("walks the author's pages in their places", async () => {
    server({ hub: false });
    await start();
    await onPage("before");
    expect(screen.queryByTestId("cs-back")).toBeNull();
    click("cs-next");
    await onPage("intro-1");
    click("cs-next");
    await onQuestion("q-t1");
    answer();
    await onPage("after-1");
    click("cs-next");
    await onPage("intro-2");
    click("cs-next");
    await onQuestion("q-t2");
    answer();
    await onPage("after-2");
    click("cs-next");
    await onPage("end");
    expect(navigateSpy).not.toHaveBeenCalled();
    click("cs-next");
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    expect(navigateSpy).toHaveBeenCalledTimes(1);
  });

  it("walks the pages after a shown verdict too", async () => {
    server({ hub: false, showCorrectAnswers: true });
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("intro-1");
    click("cs-next");
    await onQuestion("q-t1");
    click("q-answer");
    click("q-submit");
    await waitFor(() => expect(screen.getByTestId("question").dataset.verdict).toBe("true"));
    click("q-next");
    await onPage("after-1");
  });

  it("sends the answer once however many times the button is pressed", async () => {
    const s = server({ hub: false, pages: [] });
    await start();
    await onQuestion("q-t1");
    answer();
    click("q-next");
    await onQuestion("q-t2");
    expect(s.sent("answer-adaptive")).toHaveLength(1);
  });

  it("skips the last pages of a topic whose time is over, as the package does", async () => {
    const s = server({ hub: false });
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("intro-1");
    s.overrides["section-timer"] = () => res({ remainingSeconds: 0, lockedTopics: ["t1"], closedTopics: [] });
    click("cs-next");
    await onPage("intro-2");
  });

  it("tells the hour interval between attempts on the start screen", async () => {
    const s = server({ hub: false });
    s.overrides["start-adaptive"] = () => res({ code: "ATTEMPT_INTERVAL", intervalHours: 2, availableAt: "2026-12-27T12:00:00.000Z" }, 403);
    await start();
    await waitFor(() => expect(screen.getByTestId("start").dataset.cooldown).toBe("true"));
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("starts with the question when there are no pages", async () => {
    server({ hub: false, pages: [] });
    await start();
    await onQuestion("q-t1");
  });

  it("shows the pages after the results place when the results screen is hidden", async () => {
    server({
      hub: false,
      pages: [page("results", "after", null, "results", 1, { hidden: true }), page("post", "after", null, "content", 2)],
    });
    await start();
    await onQuestion("q-t1");
    answer();
    await onQuestion("q-t2");
    answer();
    await onPage("post");
    click("cs-next");
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner"));
  });
});

describe("resuming an adaptive run", () => {
  it("offers to continue without a question number", async () => {
    server({ resume: { states: {} } });
    render(<TakeTestPage />);
    expect((await screen.findByTestId("resume-note")).textContent).toBe("Незавершённый тест");
  });

  it("returns to the menu with the finished topics kept", async () => {
    const s = server({ resume: { states: { t1: "completed" }, current: null } });
    await resume();
    await onPage("hub");
    expect(card("t1").textContent).toContain("Завершена");
    expect(s.sent("start-adaptive")).toHaveLength(0);
    expect(s.sent("save-progress")).toHaveLength(0);
  });

  it("returns to the question of the running topic with the options in the same order", async () => {
    server({ resume: { states: { t1: "inProgress" }, current: "t1" } });
    const first = render(<TakeTestPage />);
    fireEvent.click(await screen.findByTestId("ts-resume"));
    await onQuestion("q-t1");
    const order = screen.getByTestId("question").dataset.order;
    first.unmount();
    await resume();
    await onQuestion("q-t1");
    expect(screen.getByTestId("question").dataset.order).toBe(order);
  });

  it("repeats the pages before a topic that has no answers yet", async () => {
    server({ hub: false, resume: { states: { t1: "completed", t2: "notStarted" }, current: "t2" } });
    await resume();
    await onPage("intro-2");
    click("cs-next");
    await onQuestion("q-t2");
  });

  it("starts from the first page when nothing was answered", async () => {
    server({ hub: false, resume: { states: {}, current: "t1" } });
    await resume();
    await onPage("before");
  });

  it("hands in an attempt left longer than the return term through the adaptive route", async () => {
    const s = server({ resume: { closedByTerm: { hours: 24 }, attempt: { contentPages: [] } } });
    await resume();
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    expect(s.sent("finish-adaptive")).toHaveLength(1);
  });

  it("hands in an attempt whose time ran out while the learner was away", async () => {
    const s = server({
      timeLimitMinutes: 5,
      resume: { states: { t1: "completed" }, attempt: { timerStartedAt: "2026-12-27T09:00:00.000Z" } },
    });
    await resume();
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    expect(s.sent("finish-adaptive")).toHaveLength(1);
  });
});

describe("time limits of an adaptive run", () => {
  it("finishes the test from the menu when its time is over", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server({
      timeLimitMinutes: 60, pages: ALL_PAGES,
      resume: { states: { t1: "completed" }, attempt: { timerStartedAt: "2026-12-27T09:00:03.000Z" } },
    });
    await resume();
    await onPage("hub");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    expect(s.sent("finish-adaptive").map((c) => c.body?.fromHub)).toEqual([undefined]);
  });

  it("closes the topic whose time is over and goes through its last pages to the menu", async () => {
    const s = server();
    await start();
    await onPage("before");
    click("cs-next");
    await onPage("hub");
    // No clock runs in the menu or on the pages: nothing was reported as entered.
    expect(s.sent("section-timer").every((c) => c.body.topicId === null)).toBe(true);
    s.overrides["section-timer"] = () => res({ remainingSeconds: 0, lockedTopics: ["t1"], closedTopics: [] });
    click("pick-t1");
    await onPage("intro-1");
    click("cs-next");
    await onPage("after-1");
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Время темы истекло" }));
    click("cs-next");
    await onPage("hub");
    expect(card("t1").textContent).toContain("Завершена");
  });

  // The scene is rebuilt whenever its text changes: a clock inside the text replaced the option
  // under the pointer every second, and a press that met the change was lost.
  it("keeps the running time out of the text of the question", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server({ resume: { states: { t1: "inProgress" }, current: "t1" } });
    s.overrides["section-timer"] = () => res({ remainingSeconds: 57, lockedTopics: [], closedTopics: [] });
    await resume();
    await onQuestion("q-t1");
    const counters = new Set<string>();
    for (let i = 0; i < 4; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      counters.add(screen.getByTestId("question").dataset.counter!);
    }
    expect([...counters]).toEqual(["Тема: О компании · Вопрос 1 из 1"]);
  });

  it("says that a topic was closed by leaving it, not by its time", async () => {
    const s = server({ resume: { states: { t1: "inProgress" }, current: "t1" } });
    s.overrides["section-timer"] = () => res({ remainingSeconds: 0, lockedTopics: ["t1"], closedTopics: ["t1"] });
    await resume();
    await onPage("after-1");
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Раздел «О компании» закрыт" }));
  });
});

describe("the time runs out while an answer is on its way", () => {
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /** An open question of `current`, three seconds before the end of the test when it has a limit. */
  const onOpenQuestion = async (current: string, options: Options = {}) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server({
      hub: false, pages: [], ...options,
      resume: {
        states: current === "t2" ? { t1: "completed", t2: "inProgress" } : { t1: "inProgress" }, current,
        attempt: { timerStartedAt: "2026-12-27T09:00:03.000Z" },
      },
    });
    await resume();
    await onQuestion(`q-${current}`);
    return s;
  };

  describe("of the test", () => {
    const limited = { timeLimitMinutes: 60 };

    it("finishes after the answer, once", async () => {
      const s = await onOpenQuestion("t1", limited);
      const release = s.hold("answer-adaptive");
      answer();
      await pass(4000);
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Время истекло" }));
      expect(s.sent("finish-adaptive")).toHaveLength(0);
      await release();
      await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
      await pass(10_000);
      expect(s.sent("finish-adaptive")).toHaveLength(1);
    });

    it("finishes without the answer when it has not come in five seconds", async () => {
      const s = await onOpenQuestion("t1", limited);
      const release = s.hold("answer-adaptive");
      answer();
      await pass(4000); // the time is over, and the wait begins
      await pass(4000);
      expect(s.sent("finish-adaptive")).toHaveLength(0);
      await pass(2000);
      expect(s.sent("finish-adaptive")).toHaveLength(1);
      await release();
      await pass(10_000);
      expect(s.sent("finish-adaptive")).toHaveLength(1);
      expect(navigateSpy).toHaveBeenCalledTimes(1);
    });

    it("finishes when the answer was lost", async () => {
      const s = await onOpenQuestion("t1", limited);
      const release = s.hold("answer-adaptive");
      s.overrides["answer-adaptive"] = () => { throw new Error("offline"); };
      answer();
      await pass(4000);
      expect(s.sent("finish-adaptive")).toHaveLength(0);
      await release();
      await waitFor(() => expect(s.sent("finish-adaptive")).toHaveLength(1));
    });

    it("sends no finish when the answer has finished the test itself", async () => {
      const s = await onOpenQuestion("t2", limited);
      const release = s.hold("answer-adaptive");
      answer();
      await pass(4000);
      await release();
      await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
      await pass(10_000);
      expect(s.sent("finish-adaptive")).toHaveLength(0);
    });

    it("leaves the verdict of the last answer on screen, and «Далее» goes to the results", async () => {
      const s = await onOpenQuestion("t2", { ...limited, showCorrectAnswers: true });
      const release = s.hold("answer-adaptive");
      click("q-answer");
      click("q-submit");
      await pass(4000);
      await release();
      await pass(10_000);
      expect(s.sent("finish-adaptive")).toHaveLength(0);
      expect(screen.getByTestId("question").dataset.verdict).toBe("true");
      click("q-next");
      await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/learner/result/a1"));
    });
  });

  describe("of the topic", () => {
    /** The clock of the topic: the server says it is over at the first ping after `spend`. */
    const topicClock = (s: ReturnType<typeof server>) => {
      let spent = false;
      s.overrides["section-timer"] = () =>
        res({ remainingSeconds: spent ? 0 : 57, lockedTopics: spent ? ["t1"] : [], closedTopics: [] });
      return { spend: async () => { spent = true; await pass(11_000); spent = false; } };
    };
    /** The answer is held for less than the page is ready to wait. */
    const answerAtTheEnd = async (s: ReturnType<typeof server>) => {
      const clock = topicClock(s);
      await pass(11_000);
      const release = s.hold("answer-adaptive");
      answer();
      const spending = clock.spend();
      await spending;
      return release;
    };

    it("asks for nothing when the answer has moved the run to the next topic", async () => {
      const s = await onOpenQuestion("t1");
      const release = await answerAtTheEnd(s);
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Время темы истекло" }));
      expect(s.sent("expire-topic-adaptive")).toHaveLength(0);
      await release();
      await onQuestion("q-t2");
      await pass(10_000);
      expect(s.sent("expire-topic-adaptive")).toHaveLength(0);
      answer();
      await waitFor(() => expect(s.sent("answer-adaptive")).toHaveLength(2));
    });

    it("closes the topic after the answer when it is still the current one", async () => {
      const s = await onOpenQuestion("t1");
      s.overrides["answer-adaptive"] = () => {
        const next = s.question("t1");
        return res({
          isCorrect: false, isFinished: false, levelTransition: null, topicTransition: null,
          nextQuestion: { ...next, id: "q-t1-easy", question: { ...next.question, id: "q-t1-easy" } },
        });
      };
      const release = await answerAtTheEnd(s);
      expect(s.sent("expire-topic-adaptive")).toHaveLength(0);
      await release();
      await onQuestion("q-t2");
      expect(s.sent("expire-topic-adaptive").map((c) => c.body)).toEqual([{ topicId: "t1" }]);
    });
  });
});
