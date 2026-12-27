/**
 * @module features/tests/editor/__tests__/use-test-editor.retry.test
 *
 * FIX-035: a save that stopped halfway, and what the next «Сохранить» sends. The server here is a small
 * stateful stand-in with the rules that matter: a version check, unique scale keys, a version bump on
 * every price of a question.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { useTestEditor, type UseTestEditorOptions } from "../use-test-editor";
import type { TestEditorModel } from "../test-editor.types";

vi.mock("@/lib/report-error", () => ({ reportClientError: vi.fn() }));

type Row = Record<string, unknown>;
interface Request { method: string; path: string; body: any }

const TEST_ID = "test-1";
let server: {
  exists: boolean; version: number; title: string; scales: Row[]; resultVariables: Row[]; measurements: Row[]; questionScoring: Row[];
};
let requests: Request[];
/** Requests to refuse once: «METHOD path-ending», optionally only for a body that satisfies the check. */
let failures: Array<{ method: string; ending: string; when?: (body: any) => boolean; before?: () => void }>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function testBody(): Row {
  return {
    id: TEST_ID, version: server.version, title: server.title, description: "", mode: "standard", status: "draft",
    overallPassRuleJson: { type: "percent", value: 70 }, passDecisionPolicy: "overall_only",
    feedbackJson: { format: "plain", text: "", links: [], assets: [] }, adaptiveSettings: null,
    sections: [{ id: "s", topicId: "topic-1", topicName: "Тема", drawCount: 5, required: true, maxQuestions: 10 }],
    scales: server.scales, resultVariables: server.resultVariables, measurements: server.measurements,
    questionScoring: server.questionScoring,
  };
}

function collection(rows: Row[], unique: string, method: string, id: string | undefined, body: Row): Response {
  if (method === "POST") {
    if (rows.some((row) => row[unique] === body[unique])) return json({ error: "Ключ уже занят" }, 409);
    const row = { ...body, id: `${unique}-${body[unique]}` };
    rows.push(row);
    return json(row, 201);
  }
  const at = rows.findIndex((row) => row.id === id);
  if (at < 0) return json({ error: "not found" }, 404);
  if (method === "DELETE") rows.splice(at, 1);
  else rows[at] = { ...rows[at], ...body };
  return json({});
}

async function answer(url: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.split("?")[0];
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, path, body });
  const failure = failures.findIndex((f) => f.method === method && path.endsWith(f.ending) && (f.when?.(body) ?? true));
  if (failure >= 0) {
    failures.splice(failure, 1)[0].before?.();
    return json({ error: "сервер занят" }, 500);
  }
  if (path === "/api/tests" && method === "POST") {
    server = { ...server, exists: true, version: 1, title: body.title };
    return json(testBody(), 201);
  }
  const [, , , id, resource, item] = path.split("/");
  if (id !== TEST_ID) return json([]);
  if (!resource) {
    if (method === "PUT") {
      if (body.expectedVersion !== server.version) {
        return json({ error: "version_conflict", currentVersion: server.version, expectedVersion: body.expectedVersion }, 409);
      }
      server.version += 1;
      server.title = body.title;
    }
    return json(testBody());
  }
  if (resource === "scales") return collection(server.scales, "key", method, item, body);
  if (resource === "result-variables") return collection(server.resultVariables, "name", method, item, body);
  if (resource === "measurements") {
    server.measurements = [
      ...server.measurements.filter((m) => m.questionId !== item), ...(body as Row[]).map((m) => ({ ...m, questionId: item })),
    ];
    return json([]);
  }
  if (resource === "question-scoring") {
    server.version += 1;
    server.questionScoring = [...server.questionScoring.filter((o) => o.questionId !== item), { ...body, questionId: item }];
    return json({});
  }
  return json({});
}

const scale = (key: string) => ({
  key, label: key, description: "", type: "number", aggregation: "sum", normalization: "none", direction: "positive",
  bands: [], learnerVisibility: "hidden", scormTarget: "none", sortOrder: 0,
});
const variable = (name: string) => ({
  name, label: name, type: "number", formula: "0", learnerVisibility: "hidden", scormTarget: "both", controlsStatus: "none",
  bands: [], outcomes: [], sortOrder: 0,
});
const measurement = (questionId: string) => ({
  questionId, scaleKey: "s1", sourceType: "question", sourceKey: null, value: 1, weight: 1,
});
const price = (questionId: string) => ({ questionId, points: 3, scoringJson: null, difficulty: null, pinnedContentHash: null });

function open(options: UseTestEditorOptions) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client }, children);
  return renderHook(() => useTestEditor(options), { wrapper }).result;
}

async function openTest() {
  const result = open({ mode: "edit", testId: TEST_ID });
  await waitFor(() => expect(result.current.model).not.toBeNull());
  return result;
}

const edit = (result: Awaited<ReturnType<typeof openTest>>, patch: object) =>
  act(() => result.current.updateModel((m) => ({ ...m, ...patch }) as TestEditorModel));
async function save(result: Awaited<ReturnType<typeof openTest>>): Promise<boolean> {
  let ok = false;
  await act(async () => { ok = await result.current.save(); });
  return ok;
}
const sent = (method: string, ending: string) => requests.filter((r) => r.method === method && r.path.endsWith(ending));

beforeEach(() => {
  server = { exists: true, version: 7, title: "Тест", scales: [], resultVariables: [], measurements: [], questionScoring: [] };
  requests = [];
  failures = [];
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(() => vi.unstubAllGlobals());

describe("повтор после частичного сбоя", () => {
  it("упала вторая шкала: повтор идёт с новой версией, первая не создаётся второй раз, вторая создаётся", async () => {
    const result = await openTest();
    edit(result, { scales: [scale("s1"), scale("s2")] });
    failures.push({ method: "POST", ending: "/scales", when: (body) => body.key === "s2" });

    expect(await save(result)).toBe(false);
    expect(result.current.saveError?.message).toBe(
      "Сохранено не всё: настройки записаны, шкалы — нет. Нажмите «Сохранить» ещё раз. Причина: сервер занят (HTTP 500)",
    );
    expect(result.current.model!.scales.map((s) => [s.key, s.id])).toEqual([["s1", "key-s1"], ["s2", undefined]]);
    expect(result.current.isDirty).toBe(true);

    expect(await save(result)).toBe(true);
    expect(result.current.conflict).toBeNull();
    expect(sent("PUT", TEST_ID).map((r) => r.body.expectedVersion)).toEqual([7, 8]);
    expect(sent("POST", "/scales").map((r) => r.body.key)).toEqual(["s1", "s2", "s2"]);
    expect(server.scales.map((s) => s.key)).toEqual(["s1", "s2"]);
    expect(result.current.isDirty).toBe(false);
  });

  it("упали показатель, вклад и цена — каждый повтор дописывает своё и ничего не повторяет", async () => {
    const result = await openTest();
    edit(result, {
      scales: [scale("s1")], resultVariables: [variable("v1"), variable("v2")], measurements: [measurement("q1"), measurement("q2")],
      scoring: { ...result.current.model!.scoring, questionOverrides: [price("q1"), price("q2")] },
    });
    failures.push(
      { method: "POST", ending: "/result-variables", when: (body) => body.name === "v2" },
      { method: "PUT", ending: "/measurements/q2" },
      { method: "PUT", ending: "/question-scoring/q2" },
    );

    expect(await save(result)).toBe(false);
    expect(result.current.saveError?.message).toContain(
      "настройки записаны, показатели, шкалы, вклады вопросов и цены вопросов — нет",
    );
    expect(await save(result)).toBe(false);
    expect(result.current.saveError?.message).toContain("вклады вопросов и цены вопросов — нет");
    expect(await save(result)).toBe(false);
    expect(result.current.saveError?.message).toContain("вклады вопросов записаны, цены вопросов — нет");
    expect(await save(result)).toBe(true);

    expect(result.current.conflict).toBeNull();
    expect(sent("POST", "/result-variables").map((r) => r.body.name)).toEqual(["v1", "v2", "v2"]);
    expect(sent("POST", "/scales")).toHaveLength(1);
    expect(sent("PUT", "/measurements/q1")).toHaveLength(1);
    expect(sent("PUT", "/question-scoring/q1")).toHaveLength(1);
    expect(server.questionScoring).toHaveLength(2);
  });

  it("тест создан, шкала упала: повтор дополняет его, второго теста и второй первой шкалы нет", async () => {
    server.exists = false;
    const result = open({ mode: "create", folderId: null });
    await waitFor(() => expect(result.current.model).not.toBeNull());
    edit(result, {
      basic: { ...result.current.model!.basic, title: "Новый" }, scales: [scale("s1"), scale("s2")],
      sections: [{
        topicId: "topic-1", topicName: "Тема", maxQuestions: 10, drawCount: 1, drawAll: false, required: true,
        timeLimit: { source: "inherit_test" }, feedback: { format: "plain", text: "" }, feedbackLinks: [], feedbackAssets: [],
        feedbackEvents: [], defaultPoints: null,
      }],
    });
    failures.push({ method: "POST", ending: "/scales", when: (body) => body.key === "s2" });

    expect(await save(result)).toBe(false);
    expect(result.current.saveError?.message).toContain("шкалы — нет");
    expect(await save(result)).toBe(true);

    expect(sent("POST", "/api/tests")).toHaveLength(1);
    expect(sent("PUT", TEST_ID).map((r) => r.body.expectedVersion)).toEqual([1]);
    expect(sent("POST", "/scales").map((r) => r.body.key)).toEqual(["s1", "s2", "s2"]);
    expect(result.current.createdId).toBe(TEST_ID);
  });

  it("сервер не ответил и на перечитывание — повтор сначала перечитывает тест", async () => {
    const result = await openTest();
    edit(result, { scales: [scale("s1"), scale("s2")] });
    failures.push({ method: "POST", ending: "/scales", when: (body) => body.key === "s2" }, { method: "GET", ending: TEST_ID });

    expect(await save(result)).toBe(false);
    expect(await save(result)).toBe(true);
    expect(sent("POST", "/scales").map((r) => r.body.key)).toEqual(["s1", "s2", "s2"]);
    expect(sent("PUT", TEST_ID).map((r) => r.body.expectedVersion)).toEqual([7, 8]);
  });
});

describe("оформление, записанное своим запросом", () => {
  it("его версию редактор засчитывает себе — следующее сохранение не конфликтует с самим собой", async () => {
    const result = await openTest();
    server.version += 1; // `PUT /design` of this very drawer
    act(() => result.current.countOwnWrite());
    expect(result.current.isDirty).toBe(false);
    edit(result, { basic: { ...result.current.model!.basic, title: "Моя правка" } });
    expect(await save(result)).toBe(true);
    expect(result.current.conflict).toBeNull();
  });
});

describe("чужая правка", () => {
  const foreignEdit = () => { server.version += 1; server.title = "Правка другого автора"; };

  it.each([["во время сбоя", true], ["между сбоем и повтором", false]])("%s — окно конфликта, а не перезапись", async (_when, during) => {
    const result = await openTest();
    edit(result, { scales: [scale("s1")], scoring: { ...result.current.model!.scoring, questionOverrides: [price("q1"), price("q2")] } });
    failures.push({ method: "PUT", ending: "/question-scoring/q2", before: during ? foreignEdit : undefined });
    expect(await save(result)).toBe(false);
    if (!during) foreignEdit();

    expect(await save(result)).toBe(false);
    expect(result.current.conflict).toMatchObject({ currentVersion: 10 });
    expect(server.title).toBe("Правка другого автора");
  });

  it("«Перезаписать»: первый же запрос несёт версию с сервера", async () => {
    const result = await openTest();
    edit(result, { basic: { ...result.current.model!.basic, title: "Моя правка" } });
    foreignEdit();
    expect(await save(result)).toBe(false);
    expect(result.current.conflict).toEqual({ currentVersion: 8, expectedVersion: 7 });

    await act(async () => { await result.current.resolveConflictOverwrite(); });
    expect(sent("PUT", TEST_ID).map((r) => r.body.expectedVersion)).toEqual([7, 8]);
    expect(result.current.conflict).toBeNull();
    expect(server.title).toBe("Моя правка");
  });
});
