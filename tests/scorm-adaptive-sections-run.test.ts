/**
 * @module tests/scorm-adaptive-sections-run
 * @description Адаптивный тест в пакете SCORM, пройденный ДО КОНЦА: по разделам подряд
 * (`linear_by_topics`) и через меню разделов (`router_by_topics`).
 *
 * В обоих порядках каждая тема играется отдельной адаптивной сессией. Итог темы терялся при её
 * закрытии, поэтому тест заканчивался «Обзором» обычного режима с нулём баллов, а в LMS уходило
 * «не сдан». Проверки наличия кода в пакете этого не видели — здесь пакет исполняется целиком:
 * `generateScormPackage` собирает его из данных в памяти, `app.js` идёт в окне jsdom, LMS — объект
 * `cmi` за `API_1484_11`, перезагрузка — новое окно с тем же `cmi`.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { generateScormPackage } from "../server/scorm-exporter";
import {
  A, B, FLOWS, click, fixture, openSco as openPackage, page, settle, sharedRuntimeBundle,
  type FixtureOptions,
} from "./helpers/adaptive-package";

// The manifest builder records a code per test id in this tracked file — leave no trace.
const IDENT = path.resolve(process.cwd(), "uploads", "scorm", "identifiers.json");
let identSnapshot: Buffer | null = null;
let bundle = "";
beforeAll(() => {
  identSnapshot = fs.existsSync(IDENT) ? fs.readFileSync(IDENT) : null;
  bundle = sharedRuntimeBundle();
}, 60000);
afterAll(() => {
  if (identSnapshot === null) {
    if (fs.existsSync(IDENT)) fs.rmSync(IDENT);
  } else {
    fs.writeFileSync(IDENT, identSnapshot);
  }
});

const build = async (o: FixtureOptions) => JSZip.loadAsync(await generateScormPackage(fixture(o) as never));

let errors: string[] = [];
let windows: any[] = [];
afterEach(() => {
  for (const w of windows) w.close();
  windows = [];
  const seen = errors;
  errors = [];
  expect(seen).toEqual([]);
});

/** Opens one SCO session over `cmi`; a second call with the same `cmi` is a reload. */
const openSco = (zip: JSZip, cmi: Record<string, string>) => openPackage(zip, cmi, { bundle, windows, errors });

const hub = (w: any) => w.document.querySelector(".router-hub");
const results = (w: any) => w.document.querySelector(".tb-adaptive-hero");
const text = (w: any) => String(w.document.getElementById("app").textContent).replace(/\s+/g, " ");
const onQuestion = (w: any) => !!(w.state.adaptiveState && !w.state.adaptiveState.isFinished);
const topicNow = (w: any) => w.state.adaptiveState.topics[0].topicId as string;

/** One answer on the adaptive question screen: the right option or the wrong one. */
async function answer(w: any, right: boolean) {
  expect(await click(w, `[data-action='select:${right ? 0 : 1}']`)).toBe(true);
  expect(await click(w, "[data-action=answer-submit]")).toBe(true); // shows the feedback
  expect(await click(w, "[data-action=answer-next]")).toBe(true);
}

/** Plays the running topic until its session closes. */
async function playTopic(w: any, right: boolean) {
  const topic = topicNow(w);
  for (let i = 0; i < 12 && onQuestion(w) && topicNow(w) === topic; i++) await answer(w, right);
}

/** «Начать», then every topic in turn; returns on the screen the run ends with. */
async function playAll(w: any, plan: Record<string, boolean>) {
  expect(await click(w, "[data-action=start-test]")).toBe(true);
  for (const topic of Object.keys(plan)) await playNext(w, topic, plan[topic]);
  if (hub(w)) expect(await click(w, "[data-nav=next]")).toBe(true);
}

async function playNext(w: any, topic: string, right: boolean) {
  if (hub(w)) expect(await click(w, `[data-action="router-select:${topic}"]`)).toBe(true);
  expect(onQuestion(w)).toBe(true);
  expect(topicNow(w)).toBe(topic);
  await playTopic(w, right);
}

/** Interactions the LMS received, by identifier. */
function interactions(cmi: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const k of Object.keys(cmi)) {
    const m = k.match(/^cmi\.interactions\.(\d+)\.id$/);
    if (m) out[cmi[k]] = cmi[`cmi.interactions.${m[1]}.learner_response`] ?? "";
  }
  return out;
}
const levelOf = (cmi: Record<string, string>, topic: string) =>
  Object.entries(interactions(cmi)).find(([id]) => id.includes(`topic_${topic}_level`))?.[1];
/** `success_status` of every topic objective the LMS received. */
const objectiveStatuses = (cmi: Record<string, string>) =>
  Object.keys(cmi).filter((k) => /^cmi\.objectives\.\d+\.success_status$/.test(k)).map((k) => cmi[k]);
const questionCount = (cmi: Record<string, string>) =>
  Object.keys(interactions(cmi)).filter((id) => /topic-[ab]-\d+/.test(id)).length;

describe.each(FLOWS)("адаптивный пакет до конца, %s", (flow) => {
  it("одна тема: достигнутый уровень на экране итогов и в LMS", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow, topics: [A] }), cmi);
    await playAll(w, { [A]: true });

    expect(results(w)).not.toBeNull();
    expect(text(w)).toContain("Продвинутый");
    expect(w.state.phase).not.toBe("review");
    expect(cmi["cmi.score.raw"]).toBe("100");
    expect(cmi["cmi.completion_status"]).toBe("completed");
    expect(cmi["cmi.success_status"]).toBe("passed");
    expect(objectiveStatuses(cmi)).toEqual(["unknown"]);
    expect(levelOf(cmi, A)).toContain("Продвинутый");
    expect(questionCount(cmi)).toBe(4);
  }, 60000);

  it("две темы: успех и провал не затирают друг друга", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow }), cmi);
    await playAll(w, { [A]: true, [B]: false });

    expect(results(w)).not.toBeNull();
    const tr = w.state.adaptiveState.result.topicResults;
    expect(tr.map((t: any) => [t.topicId, t.achievedLevelName, t.totalCorrect, t.totalQuestionsAnswered])).toEqual([
      [A, "Продвинутый", 4, 4],
      [B, null, 0, 2],
    ]);
    expect(w.state.adaptiveState.result.overallPassed).toBe(false);
    // Тема без уровня — не «failed»: вердикта адаптивный тест не выносит, курс закрыт.
    expect(objectiveStatuses(cmi)).toEqual(["unknown", "unknown"]);
    expect(cmi["cmi.success_status"]).toBe("passed");
    expect(levelOf(cmi, A)).toContain("Продвинутый");
    expect(levelOf(cmi, B)).toContain("Уровень не достигнут");
    expect(questionCount(cmi)).toBe(6);
  }, 60000);

  it("провал всех тем: итоги адаптивные, балл нулевой", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow }), cmi);
    await playAll(w, { [A]: false, [B]: false });
    expect(results(w)).not.toBeNull();
    expect(cmi["cmi.score.raw"]).toBe("0");
    expect(cmi["cmi.completion_status"]).toBe("completed");
  }, 60000);

  it("перезагрузка после первой темы: прохождение доводится до верного итога", async () => {
    const zip = await build({ flow });
    const cmi: Record<string, string> = {};
    const w = await openSco(zip, cmi);
    expect(await click(w, "[data-action=start-test]")).toBe(true);
    await playNext(w, A, true);
    w.dispatchEvent(new w.Event("pagehide"));

    const w2 = await openSco(zip, cmi);
    if (flow === "router_by_topics") {
      // The menu keeps the finished topic; only the second one is left to take.
      expect(hub(w2)).not.toBeNull();
      expect(w2.state.routerTopicStates[A]).toBe("completed");
      await playNext(w2, B, false);
      expect(await click(w2, "[data-nav=next]")).toBe(true);
    } else {
      // An adaptive run in sequence is not resumable: it starts over from the first topic.
      await playAll(w2, { [A]: true, [B]: false });
    }
    expect(results(w2)).not.toBeNull();
    const tr = w2.state.adaptiveState.result.topicResults;
    expect(tr.map((t: any) => [t.topicId, t.achievedLevelName, t.totalCorrect])).toEqual([[A, "Продвинутый", 4], [B, null, 0]]);
    expect(questionCount(cmi)).toBe(6);
  }, 60000);

  it("перезагрузка посередине темы: незаконченная тема проходится заново", async () => {
    const zip = await build({ flow, topics: [A] });
    const cmi: Record<string, string> = {};
    const w = await openSco(zip, cmi);
    expect(await click(w, "[data-action=start-test]")).toBe(true);
    if (hub(w)) await click(w, `[data-action="router-select:${A}"]`);
    await answer(w, false);
    w.dispatchEvent(new w.Event("pagehide"));

    const w2 = await openSco(zip, cmi);
    if (hub(w2)) {
      await playNext(w2, A, true);
      expect(await click(w2, "[data-nav=next]")).toBe(true);
    } else {
      await playAll(w2, { [A]: true });
    }
    expect(results(w2)).not.toBeNull();
    expect(w2.state.adaptiveState.result.topicResults[0].achievedLevelName).toBe("Продвинутый");
    expect(cmi["cmi.score.raw"]).toBe("100");
  }, 60000);

  it("время теста вышло посреди второй темы: подтверждённое засчитано", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow }), cmi);
    await click(w, "[data-action=start-test]");
    await playNext(w, A, true);
    if (hub(w)) await click(w, `[data-action="router-select:${B}"]`);
    await answer(w, true);
    await answer(w, true); // the middle level is confirmed, the top one is under way
    w.submit(true); // what the test timer calls at zero
    await settle(20);
    expect(results(w)).not.toBeNull();
    const tr = w.state.adaptiveState.result.topicResults;
    expect(tr.map((t: any) => t.achievedLevelName)).toEqual(["Продвинутый", "Средний"]);
    expect(cmi["cmi.completion_status"]).toBe("completed");
  }, 60000);

  it("время раздела вышло: тема закрыта, следующая доступна, итог полный", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow }), cmi);
    await click(w, "[data-action=start-test]");
    if (hub(w)) await click(w, `[data-action="router-select:${A}"]`);
    await answer(w, true);
    await answer(w, true);
    // What the section timer calls at zero in each flow.
    if (flow === "router_by_topics") w.returnFromTopic();
    else w.skipSectionFromCurrent(A);
    await settle(20);
    await playNext(w, B, true);
    if (hub(w)) await click(w, "[data-nav=next]");
    expect(results(w)).not.toBeNull();
    const tr = w.state.adaptiveState.result.topicResults;
    expect(tr.map((t: any) => t.achievedLevelName)).toEqual(["Средний", "Продвинутый"]);
  }, 60000);

  it("«Пройти заново»: вторая попытка идёт с чистого листа тем же порядком", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({ flow }), cmi);
    await playAll(w, { [A]: true, [B]: true });
    expect(await click(w, "[data-action=restart-adaptive]")).toBe(true);
    if (w.document.querySelector("[data-action=start-test]")) await click(w, "[data-action=start-test]");
    if (flow === "router_by_topics") {
      expect(hub(w)).not.toBeNull();
      expect(w.document.querySelectorAll("[data-action^='router-select:']").length).toBe(2);
    }
    await playNext(w, A, false);
    await playNext(w, B, false);
    if (hub(w)) await click(w, "[data-nav=next]");
    expect(results(w)).not.toBeNull();
    const tr = w.state.adaptiveState.result.topicResults;
    expect(tr.map((t: any) => t.achievedLevelName)).toEqual([null, null]);
  }, 60000);

  it("страница «После теста» за итогами остаётся достижимой", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({
      flow, topics: [A],
      pages: [page("cp-sum", "after", "results", null, "Итоги", 0), page("cp-post", "after", "info", null, "Спасибо за участие", 1)],
    }), cmi);
    await playAll(w, { [A]: true });
    expect(results(w)).not.toBeNull();
    expect(await click(w, "[data-action=finish]")).toBe(true);
    expect(text(w)).toContain("Спасибо за участие");
  }, 60000);

  it("автор скрыл экран итогов: результат уходит в LMS, экрана нет", async () => {
    const cmi: Record<string, string> = {};
    const w = await openSco(await build({
      flow, topics: [A],
      pages: [
        { ...page("cp-sum", "after", "results", null, "Итоги", 0), hidden: true },
        page("cp-post", "after", "info", null, "Спасибо за участие", 1),
      ],
    }), cmi);
    await playAll(w, { [A]: true });
    expect(results(w)).toBeNull();
    expect(text(w)).toContain("Спасибо за участие");
    expect(cmi["cmi.score.raw"]).toBe("100");
  }, 60000);
});

describe("меню разделов: страницы автора вокруг темы", () => {
  const FLOW = { flow: "router_by_topics" as const };
  const PAGES = [
    page("cp-intro", "before_topic", "intro", A, "Введение А"),
    page("cp-after", "after_topic", "info", A, "Памятка А"),
    page("cp-end", "after", "info", null, "Перед итогами", 0),
    page("cp-sum", "after", "results", null, "Итоги", 1),
  ];
  const next = (w: any) => click(w, "[data-action=section-intro-continue], [data-nav=next]");
  const start = async (o: Partial<FixtureOptions> = {}, cmi: Record<string, string> = {}, zip?: JSZip) => {
    const built = zip ?? (await build({ ...FLOW, pages: PAGES, ...o }));
    const w = await openSco(built, cmi);
    await click(w, "[data-action=start-test]");
    return w;
  };
  const pick = (w: any, topic: string) => click(w, `[data-action="router-select:${topic}"]`);

  it("введение, вопросы, памятка, меню, страница до итогов, итоги", async () => {
    const w = await start();
    expect(text(w)).not.toMatch(/\d+ вопрос/); // cards name no question count
    await pick(w, A);
    expect(onQuestion(w)).toBe(false);
    expect(text(w)).toContain("Тема А");
    expect(text(w)).not.toMatch(/\d+ вопрос/);
    await next(w);
    expect(onQuestion(w)).toBe(true);
    await playTopic(w, true);
    expect(text(w)).toContain("Памятка А");
    expect(w.state.routerTopicStates[A]).toBe("completed");
    await next(w);
    expect(hub(w)).not.toBeNull();
    await playNext(w, B, true);
    expect(hub(w)).not.toBeNull();
    await next(w);
    expect(text(w)).toContain("Перед итогами");
    await next(w);
    expect(results(w)).not.toBeNull();
    expect(w.state.adaptiveState.result.topicResults.map((t: any) => t.achievedLevelName)).toEqual(["Продвинутый", "Продвинутый"]);
  }, 60000);

  it("«Назад» с введения возвращает в меню, тема не начата", async () => {
    const w = await start();
    await pick(w, A);
    w.navigateBackOrPrevPage(); // what a layout's «Назад» calls; the default one draws no such button
    await settle(20);
    expect(hub(w)).not.toBeNull();
    expect(w.state.routerTopicStates[A] ?? "notStarted").toBe("notStarted");
    await pick(w, A);
    await next(w);
    expect(topicNow(w)).toBe(A);
  }, 60000);

  it("время темы идёт на вопросах; вышло — памятка, затем меню", async () => {
    const zip = await JSZip.loadAsync(await generateScormPackage((() => {
      const data = fixture({ ...FLOW, pages: PAGES }) as any;
      data.sections[0].timeLimitMinutes = 5;
      return data;
    })() as never));
    const w = await start({}, {}, zip);
    await pick(w, A);
    expect(w.state.sectionTimer?.topicId ?? null).toBeNull();
    await next(w);
    expect(w.state.sectionTimer.topicId).toBe(A);
    await answer(w, true);
    await answer(w, true);
    w.skipSectionFromCurrent(A); // what the section timer calls at zero
    await settle(20);
    expect(text(w)).toContain("Памятка А");
    expect(w.state.sectionTimer?.topicId ?? null).toBeNull();
    await next(w);
    expect(hub(w)).not.toBeNull();
    expect(w.state.sectionResults[A].achievedLevelName).toBe("Средний");
  }, 60000);

  it("тема без страниц после неё по истечении времени ведёт в меню, а не завершает тест", async () => {
    const w = await start({ pages: [] });
    await pick(w, A);
    await answer(w, true);
    w.skipSectionFromCurrent(A);
    await settle(20);
    expect(hub(w)).not.toBeNull();
    expect(w.state.submitted).not.toBe(true);
  }, 60000);

  it("перезагрузка на странице после темы: тема остаётся закрытой", async () => {
    const zip = await build({ ...FLOW, pages: PAGES });
    const cmi: Record<string, string> = {};
    const w = await start({}, cmi, zip);
    await pick(w, A);
    await next(w);
    await playTopic(w, true);
    expect(text(w)).toContain("Памятка А");
    w.dispatchEvent(new w.Event("pagehide"));
    const w2 = await openSco(zip, cmi);
    expect(hub(w2)).not.toBeNull();
    expect(w2.state.routerTopicStates[A]).toBe("completed");
    expect(await pick(w2, A)).toBe(false);
  }, 60000);
});

it("«Закрывать раздел при выходе»: ответы закрытой темы засчитаны после перезагрузки", async () => {
  const zip = await build({ flow: "router_by_topics", test: { closeSectionOnLeave: true, timeLimitMinutes: 30 } });
  const cmi: Record<string, string> = {};
  const w = await openSco(zip, cmi);
  await click(w, "[data-action=start-test]");
  await click(w, `[data-action="router-select:${A}"]`);
  await answer(w, true);
  await answer(w, true); // the middle level is confirmed, the learner leaves inside the top one
  w.dispatchEvent(new w.Event("pagehide"));

  const w2 = await openSco(zip, cmi);
  expect(w2.state.routerTopicStates[A]).toBe("completed");
  await playNext(w2, B, true);
  await click(w2, "[data-nav=next]");
  expect(w2.state.adaptiveState.result.topicResults.map((t: any) => t.achievedLevelName)).toEqual(["Средний", "Продвинутый"]);
}, 60000);

it.each(FLOWS)("экран итогов раздела, %s: между темами виден уровень темы, в конце — итоги теста", async (flow) => {
  const cmi: Record<string, string> = {};
  const w = await openSco(await build({ flow, test: { showSectionResults: true } }), cmi);
  await click(w, "[data-action=start-test]");
  await playNext(w, A, true);
  if (w.state.phase === "sectionResults") await click(w, "[data-action=section-continue]");
  await playNext(w, B, true);
  if (w.state.phase === "sectionResults") await click(w, "[data-action=section-continue]");
  if (hub(w)) await click(w, "[data-nav=next]");
  expect(results(w)).not.toBeNull();
  expect(w.state.adaptiveState.result.topicResults.map((t: any) => t.achievedLevelName)).toEqual(["Продвинутый", "Продвинутый"]);
}, 60000);

it("отладочный плеер видит все темы прохождения, а не только последнюю", async () => {
  const w = await openSco(await build({ flow: "router_by_topics" }), {});
  const el = w.document.createElement("script");
  el.textContent = fs.readFileSync(path.resolve("server/scorm/debug-player/assets/inspector-compute.js"), "utf8");
  w.document.body.appendChild(el);
  const path_ = () => w.TBInspector.buildAdaptivePath({ mode: "adaptive", state: w.state, TEST_DATA: w.TEST_DATA, w })
    .map((t: any) => [t.topicName, t.status, t.confirmedLevelName]);
  await click(w, "[data-action=start-test]");
  await playNext(w, A, true);
  expect(path_()).toEqual([["Тема А", "confirmed", "Продвинутый"]]);
  await click(w, `[data-action="router-select:${B}"]`);
  await answer(w, true);
  expect(path_()).toEqual([["Тема А", "confirmed", "Продвинутый"], ["Тема Б", "running", null]]);
}, 60000);

it("по порядку: «Назад» со страницы после темы не ведёт в вопросы обычного режима", async () => {
  const cmi: Record<string, string> = {};
  const w = await openSco(await build({
    flow: "linear_by_topics",
    pages: [page("cp-a0", "before_topic", "info", A, "До темы А"), page("cp-a1", "after_topic", "info", A, "После темы А")],
  }), cmi);
  await click(w, "[data-action=start-test]");
  expect(text(w)).toContain("До темы А");
  await click(w, "[data-nav=next]");
  await playTopic(w, true);
  expect(text(w)).toContain("После темы А");
  await click(w, "[data-nav=prev]");
  expect(w.document.querySelector("#question-input")).toBeNull();
  expect(text(w)).toContain("После темы А");
  await click(w, "[data-nav=next]");
  await playTopic(w, true);
  expect(results(w)).not.toBeNull();
  expect(w.state.adaptiveState.result.topicResults.map((t: any) => t.achievedLevelName)).toEqual(["Продвинутый", "Продвинутый"]);
}, 60000);
