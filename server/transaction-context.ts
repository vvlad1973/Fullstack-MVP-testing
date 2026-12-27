/**
 * @module server/transaction-context
 *
 * The transaction the current code runs in. `server/db` sends every query through it (see `runInTransaction`),
 * and {@link inSavepoint} protects it from a failure the caller is going to swallow. Kept apart from `server/db`
 * so that a service can open a savepoint without pulling the connection pool in.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** What a transaction must be able to do here: open a nested one. */
interface OpenTransaction {
  transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T>;
}

/**
 * Транзакция, внутри которой сейчас выполняется код. Пока она задана, КАЖДОЕ обращение к `db` в этом
 * асинхронном потоке идёт через неё: репозитории по-прежнему зовут глобальный `db`, и обернуть многошаговую
 * операцию в одну транзакцию можно, не меняя ни одного из них. Потоки других запросов её не видят — контекст
 * принадлежит только вызвавшему.
 */
export const transactionContext = new AsyncLocalStorage<unknown>();

/**
 * Run a step whose failure the caller catches and goes on. PostgreSQL refuses every query of a transaction after
 * the first failed one, so such a step needs a savepoint: its own writes are taken back, the rest stays usable.
 * Outside a transaction the step simply runs.
 *
 * @param work The step; it uses the ordinary `db`.
 * @returns What the step returned; its error is passed on after the rollback to the savepoint.
 */
export function inSavepoint<T>(work: () => Promise<T>): Promise<T> {
  const open = transactionContext.getStore() as OpenTransaction | undefined;
  return open ? open.transaction((tx) => transactionContext.run(tx, work)) : work();
}
