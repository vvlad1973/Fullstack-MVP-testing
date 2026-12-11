/**
 * @module server/services/analytics/topic-stats
 * @description PRD-56 FR-14, FR-14a: разрезы теста по темам и подтемам.
 *
 * Две доли, которые нельзя путать. «Прошли тему» — доля ПРОХОЖДЕНИЙ, где участник взял порог
 * темы: тот же исход «Пройдено / Не пройдено», что видит участник, посчитанный поштучно. «Доля
 * верных ответов» — доля ОТВЕТОВ, мера трудности материала. В теме из четырёх вопросов с порогом
 * «три из четырёх» все могут отвечать верно на два: доля верных 50 %, тему не прошёл никто.
 *
 * Результат темы у прохождения здесь НЕ считается — он приходит готовым из `topic-results`, где
 * пропуск стоит ноль, а цена задания и порог взяты из теста. Собственный счёт по баллам ответов
 * однажды уже разошёлся с отчётом участника: выгрузка LMS баллов за вопрос не несёт, и её
 * прохождения молча выпадали из доли, оставаясь в «В выборке».
 *
 * Колонки «вердикт» у темы нет: порог судит одну попытку, у среднего исхода нет, и третьего
 * состояния («на грани») в модели не существует.
 */

import type { ResolvedRule } from "@shared/scoring/pass-rule";

import type { AttemptTopicResult } from "./attempt-topics";
import type { PassageTopics } from "./topic-results";

/** Один ответ, отнесённый к теме и подтемам. */
export interface TopicAnswerFact {
  /** Прохождение, которому принадлежит ответ. */
  attemptId: string;
  topicId: string;
  /** Подтемы (теги вопроса, PRD-11). Ответ может попасть в несколько — это правда о данных. */
  subtopics: readonly string[];
  result: "correct" | "incorrect" | "neutral";
}

/** Разрез: тема или её подтема. */
export interface TopicSliceStats {
  /** Доля прохождений, взявших порог, от прохождений с исходом; `null` — исхода нет ни у одного. */
  passedShare: number | null;
  /** Доля верных среди оценённых ответов; `null` — оценивать было нечего. */
  correctShare: number | null;
  /** Порог в процентах; `null` — не задан или задан в баллах. */
  thresholdPercent: number | null;
  /** Сколько ПРОХОЖДЕНИЙ имеют результат этого разреза. */
  inSample: number;
  /**
   * Сколько прохождений ответили на вопросы разреза — вес доли верных. Отличается от `inSample` у
   * адаптивных, незавершённых и измерительных прохождений: ответы есть, результата темы нет.
   */
  answeredIn: number;
}

export interface SubtopicStatsRow extends TopicSliceStats {
  name: string;
}

export interface TopicStatsRow extends TopicSliceStats {
  topicId: string;
  topicName: string;
  subtopics: SubtopicStatsRow[];
}

/** Что сводится в разрезы. */
export interface TopicStatsInput {
  /** Ответы прохождений выборки обоих источников. */
  facts: readonly TopicAnswerFact[];
  /** Результаты тем прохождений выборки (`loadTopicResults`); без результата — не передаётся. */
  results: Iterable<PassageTopics>;
  /**
   * Порог темы по её идентификатору; отсутствие ключа значит «порога нет». Подтема наследует
   * порог своей темы (PRD-50 §16): своего у неё не бывает.
   */
  rules: ReadonlyMap<string, ResolvedRule | null>;
  /**
   * Название темы из справочника. Раздела, которого там нет (пункт-сценарий, удалённая тема),
   * не знает — его называет сам результат прохождения.
   */
  topicNameOf: (topicId: string) => string | undefined;
}

/** Накопитель одного разреза. */
interface Bucket {
  answeredIn: Set<string>;
  graded: number;
  correct: number;
  inSample: number;
  judged: number;
  passed: number;
}

function emptyBucket(): Bucket {
  return { answeredIn: new Set(), graded: 0, correct: 0, inSample: 0, judged: 0, passed: 0 };
}

/** Учесть ответ в разрезе. */
function addAnswer(bucket: Bucket, fact: TopicAnswerFact): void {
  bucket.answeredIn.add(fact.attemptId);
  // Измерительный ответ не идёт ни в числитель, ни в знаменатель доли верных: эталона у него
  // нет вовсе (PRD-26 FR-08), и «ноль верных» было бы про него ложью.
  if (fact.result === "neutral") return;
  bucket.graded += 1;
  if (fact.result === "correct") bucket.correct += 1;
}

/** Учесть результат прохождения; без процента оценивать было нечего, и в счёт он не идёт. */
function addResult(bucket: Bucket, result: AttemptTopicResult): void {
  if (result.percent === null) return;
  bucket.inSample += 1;
  if (result.passed === null) return;
  bucket.judged += 1;
  if (result.passed) bucket.passed += 1;
}

/** Свести накопленное в показатели разреза. */
function summarise(bucket: Bucket, rule: ResolvedRule | null): TopicSliceStats {
  return {
    passedShare: bucket.judged > 0 ? (bucket.passed / bucket.judged) * 100 : null,
    correctShare: bucket.graded > 0 ? (bucket.correct / bucket.graded) * 100 : null,
    thresholdPercent: rule?.type === "percent" ? rule.value : null,
    inSample: bucket.inSample,
    answeredIn: bucket.answeredIn.size,
  };
}

/** Свести ответы и результаты прохождений в разрезы по темам и подтемам. */
export function summariseTopics(input: TopicStatsInput): TopicStatsRow[] {
  const topics = new Map<string, { bucket: Bucket; subtopics: Map<string, Bucket>; storedName: string | null }>();
  const topicOf = (topicId: string) => {
    const topic = topics.get(topicId) ?? { bucket: emptyBucket(), subtopics: new Map<string, Bucket>(), storedName: null };
    topics.set(topicId, topic);
    return topic;
  };
  const subtopicOf = (subtopics: Map<string, Bucket>, name: string) => {
    const bucket = subtopics.get(name) ?? emptyBucket();
    subtopics.set(name, bucket);
    return bucket;
  };

  for (const fact of input.facts) {
    const topic = topicOf(fact.topicId);
    addAnswer(topic.bucket, fact);
    for (const name of new Set(fact.subtopics)) addAnswer(subtopicOf(topic.subtopics, name), fact);
  }
  for (const passage of input.results) {
    for (const [topicId, result] of passage) {
      const topic = topicOf(topicId);
      addResult(topic.bucket, result);
      topic.storedName ??= result.topicName;
      for (const [name, subtopic] of result.subtopics) {
        addResult(subtopicOf(topic.subtopics, name), subtopic);
      }
    }
  }

  return [...topics.entries()].map(([topicId, topic]) => {
    const rule = input.rules.get(topicId) ?? null;
    return {
      topicId,
      topicName: input.topicNameOf(topicId) ?? topic.storedName ?? "Без темы",
      ...summarise(topic.bucket, rule),
      subtopics: [...topic.subtopics.entries()]
        .map(([name, bucket]) => ({ name, ...summarise(bucket, rule) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
}
