/**
 * @module server/services/mail-queue
 * @description The one door through which assignment letters leave the server. A mailing to a large
 * group used to open a connection to the mail server for every person at once; here no more than
 * {@link MAIL_CONCURRENCY} letters are on their way at any moment and the rest wait. A letter somebody
 * is waiting for — a resend — goes ahead of a mailing.
 *
 * The queue lives in memory. What has not left when the server stops is lost with it; the links of
 * those letters stay marked `queued` in the database and are turned into «not sent» at the next start
 * (`failQueuedAssignmentLinks`).
 */

/** How many letters may be on their way at the same time. */
export const MAIL_CONCURRENCY = 5;

/** The letter was not sent because the server is stopping. */
export class MailQueueStoppedError extends Error {
  constructor() {
    super("The mail queue is stopped");
    this.name = "MailQueueStoppedError";
  }
}

/** A letter waiting for its turn. */
interface WaitingLetter {
  /** Send it; never rejects, the outcome goes to whoever asked. */
  start: () => Promise<void>;
  /** Tell whoever asked that it will not be sent. */
  refuse: () => void;
}

/** A queue of letters with a limit on how many are sent at once. */
export class MailQueue {
  private readonly urgent: WaitingLetter[] = [];
  private readonly ordinary: WaitingLetter[] = [];
  private running = 0;
  private stopped = false;
  private onIdle: Array<() => void> = [];

  /** @param limit How many letters may be on their way at the same time. */
  constructor(private readonly limit: number = MAIL_CONCURRENCY) {}

  /**
   * Send a letter when its turn comes.
   *
   * @param send Sends the letter.
   * @param options `urgent` — somebody waits for the answer, so the letter goes ahead of a mailing.
   * @returns What `send` returned. Rejects with its error, or with {@link MailQueueStoppedError}.
   */
  run<T>(send: () => Promise<T>, options: { urgent?: boolean } = {}): Promise<T> {
    if (this.stopped) return Promise.reject(new MailQueueStoppedError());
    return new Promise<T>((resolve, reject) => {
      (options.urgent ? this.urgent : this.ordinary).push({
        // An async function, so that an error thrown before the first await is a rejection as well.
        start: async () => {
          try {
            resolve(await send());
          } catch (error) {
            reject(error);
          }
        },
        refuse: () => reject(new MailQueueStoppedError()),
      });
      this.next();
    });
  }

  /**
   * Take no more letters: those waiting are refused, those on their way are finished.
   *
   * @returns Resolves when the last letter on its way is done.
   */
  stop(): Promise<void> {
    this.stopped = true;
    for (const letter of [...this.urgent.splice(0), ...this.ordinary.splice(0)]) letter.refuse();
    if (this.running === 0) return Promise.resolve();
    return new Promise((resolve) => { this.onIdle.push(resolve); });
  }

  /** Fill the free places. */
  private next(): void {
    while (this.running < this.limit) {
      const letter = this.urgent.shift() ?? this.ordinary.shift();
      if (!letter) break;
      this.running++;
      void letter.start().then(() => {
        this.running--;
        this.next();
      });
    }
    if (this.running === 0) for (const done of this.onIdle.splice(0)) done();
  }
}

/** The queue of this server. */
export const mailQueue = new MailQueue();
