/**
 * @module tests/mail-queue.test
 * @description Unit coverage for {@link module:server/services/mail-queue}: how many letters leave at
 * the same time, what one failed letter does to the others, who goes first, and what happens to the
 * letters still waiting when the server stops.
 */
import { describe, expect, it } from "vitest";
import { MailQueue, MailQueueStoppedError } from "../server/services/mail-queue";

/** A letter the test finishes by hand. */
function letter() {
  let finish!: (value: string) => void;
  let fail!: (error: Error) => void;
  const done = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  const state = { started: false };
  return { state, finish, fail, send: () => { state.started = true; return done; } };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const startedOf = (letters: Array<ReturnType<typeof letter>>) => letters.map((one) => one.state.started);

describe("MailQueue", () => {
  it("sends no more than five letters at once and takes the next one as a place frees up", async () => {
    const queue = new MailQueue();
    const letters = Array.from({ length: 7 }, letter);
    const results = letters.map((one) => queue.run(one.send));
    await tick();
    expect(startedOf(letters)).toEqual([true, true, true, true, true, false, false]);

    letters[2].finish("third");
    await tick();
    expect(startedOf(letters)).toEqual([true, true, true, true, true, true, false]);

    letters.forEach((one, i) => one.finish(`letter ${i}`));
    expect(await Promise.all(results)).toHaveLength(7);
  });

  it("hands a failure to its own sender and keeps sending the rest", async () => {
    const queue = new MailQueue(1);
    const failed = queue.run(async () => { throw new Error("refused"); });
    const thrown = queue.run(() => { throw new Error("broken"); });
    const next = queue.run(async () => "sent");
    await expect(failed).rejects.toThrow("refused");
    await expect(thrown).rejects.toThrow("broken");
    expect(await next).toBe("sent");
  });

  it("lets a letter somebody waits for go ahead of a mailing", async () => {
    const queue = new MailQueue(1);
    const [running, mailing, urgent] = [letter(), letter(), letter()];
    void queue.run(running.send);
    void queue.run(mailing.send);
    void queue.run(urgent.send, { urgent: true });
    running.finish("");
    await tick();
    expect(startedOf([mailing, urgent])).toEqual([false, true]);
  });

  it("takes no new letters after a stop and waits for the ones on their way", async () => {
    const queue = new MailQueue(1);
    const [running, waiting] = [letter(), letter()];
    const first = queue.run(running.send);
    const second = queue.run(waiting.send);
    const refused = expect(second).rejects.toBeInstanceOf(MailQueueStoppedError);

    let stopped = false;
    const stop = queue.stop().then(() => { stopped = true; });
    await refused;
    await tick();
    expect(stopped).toBe(false);

    running.finish("sent");
    await stop;
    expect(await first).toBe("sent");
    expect(waiting.state.started).toBe(false);
    await expect(queue.run(async () => "late")).rejects.toBeInstanceOf(MailQueueStoppedError);
  });

  it("stops at once when nothing is on its way", async () => {
    await expect(new MailQueue().stop()).resolves.toBeUndefined();
  });
});
