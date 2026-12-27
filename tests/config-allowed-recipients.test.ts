/**
 * @module tests/config-allowed-recipients
 * @description `email.allowedRecipients` — whom an instance may write to. `null` means everybody and
 * is what an installation that says nothing gets; a list closes the mail to everyone else. A value of
 * a wrong type is read as an empty list: a typo must not open the mail of a stand to real people.
 *
 * The shipped files are checked too: the stand and development work on copies of real accounts, so
 * their lists have to be there, and the working installations must not have one.
 */
import { describe, it, expect } from "vitest";
import { getConfig } from "@vvlad1973/utils";
import { shape } from "../server/config";

const recipients = (allowedRecipients: unknown) => shape({ email: { allowedRecipients } }).email.allowedRecipients;

describe("email.allowedRecipients", () => {
  it("без настройки и при null — без ограничений", () => {
    expect(shape({}).email.allowedRecipients).toBeNull();
    expect(recipients(null)).toBeNull();
  });

  it("список приводится к нижнему регистру, пробелы и повторы убираются", () => {
    expect(recipients([" Tester@X.test ", "tester@x.test", "@Example.com"])).toEqual(["tester@x.test", "@example.com"]);
    expect(recipients("a@x.test, b@x.test")).toEqual(["a@x.test", "b@x.test"]);
  });

  it("пустой список и негодное значение — никому", () => {
    for (const value of [[], "", {}, 0, true]) expect(recipients(value)).toEqual([]);
  });

  it.each(["test", "development"])("config/%s.config.jsonc: список есть и не пуст", async (name) => {
    const raw = await getConfig("./", [`config/${name}.config.jsonc`]);
    expect(shape(raw as Record<string, unknown>).email.allowedRecipients?.length).toBeGreaterThan(0);
  });

  it.each(["production.config", "mirror.config", "config"])("config/%s.jsonc: ограничений нет", async (name) => {
    const raw = await getConfig("./", [`config/${name}.jsonc`]);
    expect(shape(raw as Record<string, unknown>).email.allowedRecipients).toBeNull();
  });
});
