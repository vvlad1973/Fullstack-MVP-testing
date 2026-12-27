/**
 * @module shared/users/password-policy.test
 *
 * The rule of a new password, and its copies in the scripts that run inside the container and
 * cannot import the shared module: one table for all of them.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { passwordRefusal } from "./password-policy";

const CASES: Array<[string, ReturnType<typeof passwordRefusal>]> = [
  ["", "too_short"],
  ["abcdef1", "too_short"],
  ["abcdef12", null],
  ["Aa1!@#$%^&*()_+-=[]{};':\"\\|,.<>/?`~", null],
  ["with space1", "bad_characters"],
  ["парольпароль", "bad_characters"],
  ["пароль", "too_short"],
];

/** The rule a container script carries between its two markers. */
function ruleOf(script: string): typeof passwordRefusal {
  const source = readFileSync(script, "utf8");
  const body = /\/\/ password-policy:start[^\n]*\n([\s\S]*?)\/\/ password-policy:end/.exec(source);
  if (!body) throw new Error(`${script}: no password-policy block`);
  return new Function(`${body[1]}; return passwordRefusal;`)() as typeof passwordRefusal;
}

describe.each([
  ["shared", () => passwordRefusal],
  ["set-password.mjs", () => ruleOf("scripts/deploy/set-password.mjs")],
  ["create-admin.mjs", () => ruleOf("scripts/deploy/create-admin.mjs")],
])("%s", (_name, rule) => {
  it.each(CASES)("%j -> %s", (password, expected) => {
    expect(rule()(password)).toBe(expected);
  });
});
