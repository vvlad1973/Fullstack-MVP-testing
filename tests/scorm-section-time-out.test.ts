/**
 * @module tests/scorm-section-time-out
 * @description The time of a section in the SCORM package of a STANDARD test. When it runs out the
 * section is closed and the learner goes on (to the menu, or to the next topic); the clock stands
 * outside the questions and the review of the section. The package is played whole, with a real
 * countdown of about a second.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { generateScormPackage } from "../server/scorm-exporter";
import { A, B, click, openSco, settle, sharedRuntimeBundle } from "./helpers/adaptive-package";
import { standardFixture, type StandardOptions } from "./helpers/standard-sections";

// The manifest builder records a code per test id in this tracked file: leave no trace.
const IDENT = path.resolve(process.cwd(), "uploads", "scorm", "identifiers.json");
let identSnapshot: Buffer | null = null;
let bundle = "";
beforeAll(() => {
  identSnapshot = fs.existsSync(IDENT) ? fs.readFileSync(IDENT) : null;
  bundle = sharedRuntimeBundle();
}, 60000);
afterAll(() => {
  if (identSnapshot) fs.writeFileSync(IDENT, identSnapshot);
  else if (fs.existsSync(IDENT)) fs.rmSync(IDENT);
});

let errors: string[] = [];
let windows: any[] = [];
afterEach(() => {
  for (const w of windows) w.close();
  windows = [];
  const seen = errors;
  errors = [];
  expect(seen).toEqual([]);
});

const SHORT = 0.025; // 1.5 s
const LONGER = 2600;
const build = async (o: StandardOptions) => JSZip.loadAsync(await generateScormPackage(standardFixture(o) as never));
const open = (zip: JSZip, cmi: Record<string, string> = {}) => openSco(zip, cmi, { bundle, windows, errors });

/** Name of the screen the learner sees. */
function screen(w: any): string {
  const t = String(w.document.getElementById("app").textContent).replace(/\s+/g, " ");
  if (w.state.submitted) return "итоги";
  if (w.state.phase === "review") return "обзор";
  if (w.state.phase === "sectionResults") return "итоги раздела";
  if (w.document.querySelector(".router-hub")) return "меню";
  if (w.state.phase === "question") return `вопрос ${w.state.flatQuestions[w.state.currentIndex].topicId}`;
  return t.match(/(До теста|После теста|Перед topic-\w|После topic-\w)/)?.[1] ?? t.slice(0, 80);
}
const next = (w: any) => click(w, "[data-action=section-intro-continue], [data-nav=next], [data-action=section-continue]");
const pick = (w: any, topic: string) => click(w, `[data-action="router-select:${topic}"]`);
/** Walks forward through pages until the named screen. */
async function goTo(w: any, name: string) {
  for (let i = 0; i < 8 && screen(w) !== name; i++) expect(await next(w)).toBe(true);
  expect(screen(w)).toBe(name);
}
async function answer(w: any, right = true) {
  const id = w.state.flatQuestions[w.state.currentIndex].question.id;
  await click(w, `[data-action='select:${right ? 0 : 1}']`);
  await click(w, "[data-action=answer-submit], [data-action=answer-next], [data-action=test-finish]");
  if (w.state.phase === "question" && w.state.flatQuestions[w.state.currentIndex].question.id === id) {
    await click(w, "[data-action=answer-next]");
  }
}
async function playTopic(w: any, topic: string) {
  await goTo(w, `вопрос ${topic}`);
  await answer(w);
  await answer(w);
}
async function begin(w: any, topic?: string) {
  await click(w, "[data-action=start-test]");
  if (!topic) return;
  await goTo(w, "меню");
  expect(await pick(w, topic)).toBe(true);
  await goTo(w, `вопрос ${topic}`);
}

describe("меню разделов", () => {
  const flow = "router_by_topics" as const;

  it.each([["первая в выдаче", A, B], ["последняя в выдаче", B, A]])(
    "время вышло на вопросе, тема %s: страница после темы, итоги раздела, меню", async (_n, topic, other) => {
      const cmi: Record<string, string> = {};
      const w = await open(await build({ flow, limits: { [topic]: SHORT } }), cmi);
      await begin(w, topic);
      await answer(w);
      await settle(LONGER);
      expect(w.state.submitted).not.toBe(true);
      expect(screen(w)).toBe(`После ${topic}`);
      expect(w.document.getElementById("center-toast")?.textContent).toContain("Время темы истекло");
      await next(w);
      expect(screen(w)).toBe("итоги раздела");
      await next(w);
      expect(screen(w)).toBe("меню");
      expect(w.state.routerTopicStates[topic]).toBe("completed");
      expect(w.state.sectionPassed[topic]).toBe(true); // 1 of 2, the threshold is 50 %
      expect(await pick(w, topic)).toBe(false);
      expect(await pick(w, other)).toBe(true);
      await playTopic(w, other);
      await goTo(w, "меню");
      await goTo(w, "После теста");
      await next(w);
      expect(screen(w)).toBe("итоги");
      expect(cmi["cmi.score.raw"]).toBe("75");
    }, 60000);

  it("время вышло на обзоре с открытым окном подтверждения: окно закрыто, обзора больше нет", async () => {
    const w = await open(await build({ flow, limits: { [A]: 0.06 }, test: { allowReturnToUnanswered: true } }));
    await begin(w, A);
    await click(w, "[data-action=answer-skip]");
    await click(w, "[data-action=answer-skip]");
    await goTo(w, "обзор");
    await click(w, "[data-action=finish-review]");
    expect(w.document.getElementById("tb-finish-modal")).not.toBeNull();
    await settle(4800);
    expect(w.document.getElementById("tb-finish-modal")).toBeNull();
    expect(screen(w)).toBe("итоги раздела"); // the page after the topic has been read already
    await next(w);
    expect(screen(w)).toBe("меню");
  }, 60000);

  it("обзор открыт с вопроса: страница после темы ещё не прочитана и показывается", async () => {
    const w = await open(await build({ flow, limits: { [A]: 0.04 }, test: { allowReturnToUnanswered: true } }));
    await begin(w, A);
    await click(w, "[data-action=answer-skip]");
    w.goToReview(true);
    await settle(3400);
    expect(screen(w)).toBe(`После ${A}`);
    await next(w);
    expect(screen(w)).toBe("итоги раздела");
  }, 60000);

  it("вне вопросов время стоит: страница после темы, итоги раздела, меню", async () => {
    const w = await open(await build({ flow, limits: { [A]: 0.05 } }));
    await begin(w, A);
    await answer(w);
    await answer(w);
    for (const name of [`После ${A}`, "итоги раздела", "меню"]) {
      expect(screen(w)).toBe(name);
      await settle(3400);
      expect(screen(w)).toBe(name);
      if (name !== "меню") await next(w);
    }
    expect(w.state.submitted).not.toBe(true);
  }, 60000);

  it("«После успешного прохождения»: просроченная тема без балла не открывает следующую и не держит завершение", async () => {
    const w = await open(await build({
      flow, limits: { [A]: SHORT },
      flowPolicy: { sectionUnlockRules: { [B]: { mode: "after_sections_passed", sectionIds: [A] } }, routerCompletionPolicy: "all_required_passed" },
    }));
    await begin(w, A);
    await settle(LONGER);
    await goTo(w, "меню");
    expect(w.state.sectionPassed[A]).toBe(false);
    expect(w.state.routerTopicStates[A]).toBe("completed");
    expect(await pick(w, B)).toBe(false);
    await goTo(w, "После теста");
  }, 60000);

  it("перезагрузка после конца времени: в вопросы не вернуться, тема закрывается", async () => {
    const zip = await build({ flow, limits: { [A]: SHORT } });
    const cmi: Record<string, string> = {};
    const w = await open(zip, cmi);
    await begin(w, A);
    await answer(w);
    await settle(LONGER);
    expect(screen(w)).toBe(`После ${A}`);
    w.dispatchEvent(new w.Event("pagehide"));
    const w2 = await open(zip, cmi);
    await settle(1500);
    await goTo(w2, "меню");
    expect(w2.state.routerTopicStates[A]).toBe("completed");
    expect(w2.state.submitted).not.toBe(true);
  }, 60000);

  it("без страниц и без итогов раздела время ведёт прямо в меню", async () => {
    const w = await open(await build({ flow, limits: { [A]: SHORT }, pages: [], test: { showSectionResults: false } }));
    await begin(w, A);
    await settle(LONGER);
    expect(screen(w)).toBe("меню");
  }, 60000);
});

describe("темы подряд", () => {
  const flow = "linear_by_topics" as const;

  it("страница после темы и итоги раздела не пролистываются сами", async () => {
    const w = await open(await build({ flow, limits: { [A]: 0.05 } }));
    await begin(w);
    await playTopic(w, A);
    for (const name of [`После ${A}`, "итоги раздела"]) {
      expect(screen(w)).toBe(name);
      await settle(3400);
      expect(screen(w)).toBe(name);
      await next(w);
    }
    expect(screen(w)).toBe(`Перед ${B}`);
  }, 60000);

  it("время вышло: дальше страница перед следующей темой; у последней страница «После теста»", async () => {
    const w = await open(await build({ flow, limits: { [A]: SHORT, [B]: SHORT } }));
    await begin(w);
    await goTo(w, `вопрос ${A}`);
    await settle(LONGER);
    expect(screen(w)).toBe(`Перед ${B}`);
    await goTo(w, `вопрос ${B}`);
    await settle(LONGER);
    expect(screen(w)).toBe("После теста");
  }, 60000);
});
