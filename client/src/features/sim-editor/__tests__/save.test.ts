/**
 * @module features/sim-editor/__tests__/save
 * @description Plan Э2, task 8: the autosave in this browser and its transfer, the calls to the draft
 * addresses (409 is a conflict, a failed network is offline, the draft marks of imports go along), the restore
 * banner's time.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyScenario } from "@shared/sim/presets";
import { DraftRequestError, OfflineError, buildArchive, readArchive, saveDraft, writeAutosave } from "../save/api";
import {
  autosaveKey, clearLocalAutosave, dropOwnerlessAutosave, pickAutosave, readLocalAutosave, writeLocalAutosave,
} from "../save/autosave";
import { plural, stampLabel } from "../window/save-status";
import { fileSummary } from "../save/save-dialogs";

const doc = emptyScenario({ title: "Т", task: "" });

/** A storage over a map. */
function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

afterEach(() => vi.unstubAllGlobals());

describe("автокопия в браузере", () => {
  it("пишется под человеком и вопросом, читается и стирается", () => {
    const st = memory();
    writeLocalAutosave(st, "anna", "q1", doc, new Date("2026-12-13T10:00:00Z"));
    expect(readLocalAutosave(st, "anna", "q1")).toEqual({ scenario: doc, at: "2026-12-13T10:00:00.000Z" });
    expect(readLocalAutosave(st, "anna", "q2")).toBeNull();
    clearLocalAutosave(st, "anna", "q1");
    expect(readLocalAutosave(st, "anna", "q1")).toBeNull();
  });

  it("черновик одного автора другому не предлагается, а сам автор, вернувшись, его видит", () => {
    const st = memory();
    writeLocalAutosave(st, "anna", "q1", doc);
    expect(readLocalAutosave(st, "boris", "q1")).toBeNull();
    writeLocalAutosave(st, "boris", "q1", { ...doc, title: "Борис" });
    clearLocalAutosave(st, "boris", "q1");
    expect(readLocalAutosave(st, "anna", "q1")?.scenario).toEqual(doc);
  });

  it("черновик прежнего вида, без владельца, удаляется и никому не показывается", () => {
    const st = memory();
    st.setItem("tb.simEditor.autosave.q1", JSON.stringify({ scenario: doc, at: "2026-12-13T10:00:00Z" }));
    st.setItem("tb.simEditor.autosave.q2", "other question");
    writeLocalAutosave(st, "anna", "q1", doc);
    expect(readLocalAutosave(st, "boris", "q1")).toBeNull();

    dropOwnerlessAutosave(st, "q1");
    expect([...st.m.keys()].sort()).toEqual(["tb.simEditor.autosave.q2", autosaveKey("anna", "q1")].sort());
    expect(() => dropOwnerlessAutosave(null, "q1")).not.toThrow();
  });

  it("к восстановлению предлагается более новая из двух", () => {
    const local = { scenario: doc, at: "2026-12-13T10:00:00Z" };
    expect(pickAutosave({ scenario: 1, at: "2026-12-13T09:00:00Z" }, local)).toMatchObject({ local: true });
    expect(pickAutosave({ scenario: 1, at: "2026-12-13T11:00:00Z" }, local)).toMatchObject({ local: false, scenario: 1 });
    expect(pickAutosave(null, null)).toBeNull();
  });
});

describe("адреса черновика", () => {
  it("409 — ошибка с телом конфликта", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "x", revision: 5, savedBy: { id: "u", name: "Автор" }, savedAt: null }), { status: 409 })));
    const e = await saveDraft("q1", doc, 3).catch((x) => x);
    expect(e).toBeInstanceOf(DraftRequestError);
    expect(e.status).toBe(409);
    expect(e.body.revision).toBe(5);
  });

  it("сохранение и автокопия несут пометки заготовок импорта (И2, Р12)", async () => {
    const answer = JSON.stringify({ revision: 1, savedAt: "x", at: "x" });
    const fetchMock = vi.fn(async () => new Response(answer, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const marks = [{ kind: "pause" as const, device: "d", scene: "s", pin: "null" }];
    await saveDraft("q1", doc, 0, marks);
    await writeAutosave("q1", doc);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const bodies = calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies[0]).toMatchObject({ revision: 0, marks });
    expect(bodies[1].marks).toEqual([]);
  });

  it("сбой сети — нет связи", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(saveDraft("q1", doc, 0)).rejects.toBeInstanceOf(OfflineError);
  });

  it("загрузка файла — только чтение архива для окна, без ревизии", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, errors: [], warnings: [], scenario: doc }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await readArchive("q1", new File(["zip"], "a.scenario.zip"));
    expect(r.scenario).toEqual(doc);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/questions/q1/scenario-draft/archive");
    expect((init.body as FormData).has("revision")).toBe(false);
  });

  it("выгрузка — документ окна, имя файла из заголовка", async () => {
    const fetchMock = vi.fn(async () => new Response("zip", {
      status: 200,
      headers: { "Content-Disposition": `attachment; filename="scenario.zip"; filename*=UTF-8''${encodeURIComponent("Т.scenario.zip")}` },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await buildArchive("q1", doc);
    expect(r.name).toBe("Т.scenario.zip");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/questions/q1/scenario-draft/archive/build");
    expect(JSON.parse(String(init.body))).toEqual({ scenario: doc });
  });
});

describe("подписи", () => {
  it("время плашки автокопии — «дд.ММ, чч:мм»", () => {
    const d = new Date(2026, 9, 17, 14, 7);
    expect(stampLabel(d.toISOString())).toBe("17.10, 14:07");
    expect(stampLabel(null)).toBe("");
  });

  it("множественное число и сводка файла", () => {
    expect(plural(1, ["сцена", "сцены", "сцен"])).toBe("1 сцена");
    expect(plural(13, ["изображение", "изображения", "изображений"])).toBe("13 изображений");
    expect(plural(22, ["устройство", "устройства", "устройств"])).toBe("22 устройства");
    expect(fileSummary(doc)).toBe("0 сцен · 0 изображений · 1 устройство");
  });
});
