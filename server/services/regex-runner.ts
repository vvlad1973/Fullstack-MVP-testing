/**
 * @module server/services/regex-runner
 *
 * Исполнитель авторских регулярных выражений с бюджетом времени (PRD-57 FR-28q).
 *
 * Зачем он вообще: выражение пишет автор, а исполняется оно в НАШЕМ процессе. Node
 * однопоточен, и `^(\S+\s?)+ надзору$` на ответе из тридцати символов считается 27 секунд
 * (§6.4) — всё это время сервер не обслуживает никого. Прервать регулярное выражение в
 * JavaScript нельзя: единственная управа — исполнять его в потоке, который можно убить.
 *
 * Четыре решения, каждое со своей причиной:
 *
 *   1. **Поток ДОЛГОЖИВУЩИЙ.** Запуск потока стоит десятки миллисекунд, а попытка
 *      приносит правила пачкой. Сторож с таймером даёт ту же гарантию дешевле.
 *   2. **Задания идут ПО ОДНОМУ.** Отправив пачку, мы не узнаем, какое задание подвесило
 *      поток, и потеряли бы вердикты остальных вместе с ним.
 *   3. **Код потока — строка, а не файл.** Продакшен-сборка склеивается esbuild в один
 *      `dist/index.cjs`, и отдельного файла воркера там просто нет. `eval: true` избавляет
 *      от ветки «в разработке один путь, в сборке другой» — то есть от целого класса
 *      дефектов, которые видно только на проде.
 *   4. **Очередь ОДНА на весь процесс** (FIX-001). Поток общий для веб-попыток, телеметрии и
 *      импорта, а его ответ не подписан: два слушателя на одном сообщении отдали бы вердикт
 *      первого участника второму. Поэтому задание берёт поток, вешает слушателей и заводит
 *      таймер только в свою очередь — ожидание соседа в бюджет не входит.
 */
import { Worker } from "node:worker_threads";

/** Одно задание: выражение автора и ответ участника. */
export interface ExpressionJob {
  source: string;
  answer: string;
}

/** Вердикт по заданию: подошло, не подошло либо «не уложилось в бюджет». */
export type ExpressionVerdict = boolean | "budget";

/**
 * Код потока. Компилирует выражение и проверяет ответ — больше ничего, потому что всё
 * остальное можно сделать снаружи, а здесь каждая лишняя строка исполняется в месте,
 * которое мы намерены убивать.
 *
 * Флаги те же, что у общего модуля сравнения (`shared/answer-check/regex`): `i` и только
 * он. Держать их в двух местах приходится потому, что поток не видит модулей приложения;
 * расхождение поймает тест паритета.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", (job) => {
  let verdict = false;
  try {
    verdict = new RegExp(job.source, "i").test(job.answer);
  } catch {
    verdict = false;
  }
  parentPort.postMessage(verdict);
});
`;

let worker: Worker | null = null;

/**
 * Tail of the process-wide job queue. It never rejects: a failed job must not break the chain
 * for the jobs behind it.
 */
let queueTail: Promise<unknown> = Promise.resolve();

/** Поднять поток, если он ещё не поднят (или был убит по бюджету). */
function ensureWorker(): Worker {
  if (worker) return worker;
  const started = new Worker(WORKER_SOURCE, { eval: true });
  // Поток не должен держать процесс живым: он обслуживает запросы, а не наоборот.
  started.unref();
  started.on("error", () => forgetWorker(started));
  worker = started;
  return started;
}

/**
 * Drop a failed thread. Only the CURRENT one: a late error of a killed thread must not detach
 * the thread that has already replaced it.
 */
function forgetWorker(failed: Worker): void {
  if (worker === failed) worker = null;
}

/** Убить поток: он завис на выражении, и вернуть его к жизни нельзя. */
async function killWorker(): Promise<void> {
  const current = worker;
  worker = null;
  if (current) await current.terminate();
}

/**
 * Проверить ответы выражениями, уложившись в бюджет.
 *
 * @param jobs     Задания в том порядке, в каком идут правила.
 * @param budgetMs Сколько миллисекунд отводится ОДНОМУ сравнению.
 * @returns Вердикты в том же порядке; `"budget"` там, где сравнение не уложилось.
 */
export async function checkExpressions(
  jobs: readonly ExpressionJob[],
  budgetMs: number,
): Promise<ExpressionVerdict[]> {
  if (jobs.length === 0) return [];
  const verdicts: ExpressionVerdict[] = [];
  for (const job of jobs) {
    verdicts.push(await enqueue(() => runOne(job, budgetMs)));
  }
  return verdicts;
}

/**
 * Run a job after every job queued before it, whoever queued them.
 *
 * @param job Job to start once its turn comes.
 * @returns The result of the job.
 */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const turn = queueTail.then(job);
  queueTail = turn.catch(() => undefined);
  return turn;
}

/** Одно задание со сторожем: не ответил вовремя — поток убит, вердикт «не уложилось». */
function runOne(job: ExpressionJob, budgetMs: number): Promise<ExpressionVerdict> {
  const current = ensureWorker();
  return new Promise<ExpressionVerdict>((resolve) => {
    let settled = false;
    const finish = (verdict: ExpressionVerdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current.off("message", onMessage);
      current.off("error", onError);
      resolve(verdict);
    };
    const onMessage = (verdict: boolean) => finish(verdict === true);
    // Упавший поток — это не «неверно» и не «не уложилось»: сравнение не состоялось,
    // и ответ идёт тем же путём, что и превысивший бюджет.
    const onError = () => {
      forgetWorker(current);
      finish("budget");
    };
    const timer = setTimeout(() => {
      void killWorker();
      finish("budget");
    }, Math.max(1, budgetMs));

    current.on("message", onMessage);
    current.on("error", onError);
    current.postMessage(job);
  });
}

/** Погасить поток — для тестов и для остановки процесса. */
export async function shutdownRegexRunner(): Promise<void> {
  await killWorker();
}
