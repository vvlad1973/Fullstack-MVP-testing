/**
 * @module server/services/review-anchor
 *
 * PRD-52 FR-19/FR-20: описание якоря комментария — снимок контекста строкой и пин
 * содержимого хешем.
 *
 * Зачем снимок. Комментарий переживает объект: вопрос удаляют, страницу убирают из
 * теста, а история приёмки должна остаться читаемой. Поэтому ярлык («Раздел «X» ·
 * Вопрос «…»») пишется РЯДОМ с комментарием в момент создания, а не собирается при
 * каждом чтении — иначе список комментариев тянул бы за собой всё содержимое теста
 * и всё равно бледнел после удаления.
 *
 * Зачем пин. Автор правит вопрос по комментарию и через неделю не помнит, какие из
 * открытых веток он уже разобрал. Хеш содержимого на момент комментария отвечает на
 * этот вопрос механически: разошёлся — значит, объект с тех пор менялся. Тот же
 * приём уже применён в `test_question_scoring.pinned_content_hash`.
 */

import { storage } from "../storage";
import type { ReviewAnchor } from "@shared/review/anchor";
import { contentPageTitle } from "./content-page-title";
import { questionReviewHash, sha256 } from "./review-content-hash";

/** Что сохраняется рядом с комментарием в момент создания. */
export interface AnchorSnapshot {
  contextLabel: string | null;
  pinnedContentHash: string | null;
}

/** Предел ярлыка: он живёт в строке списка и не должен её распирать. */
const LABEL_MAX = 160;

/** Обрезает по границе, добавляя многоточие. */
function clamp(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…";
}

/**
 * Хеш содержимого якоря. `null` там, где устаревать нечему: экраны и тест целиком
 * не имеют собственного содержимого, за которым стоит следить.
 *
 * Для вопроса берутся ровно те поля, о которых спорит рецензент: формулировка,
 * варианты, ключ и обратная связь. Сложность, теги и цена в тесте намеренно НЕ
 * учитываются — их правка не делает комментарий о формулировке устаревшим.
 */
export async function anchorContentHash(anchor: ReviewAnchor): Promise<string | null> {
  switch (anchor.kind) {
    case "question": {
      if (!anchor.questionId) return null;
      const question = await storage.getQuestion(anchor.questionId);
      if (!question) return null;
      return questionReviewHash(question);
    }
    case "content-page": {
      if (!anchor.contentPageId) return null;
      const page = await storage.getContentPage(anchor.contentPageId);
      if (!page) return null;
      // Содержимое страницы целиком лежит в значениях плейсхолдеров варианта.
      return sha256([page.valuesJson ?? null, page.templateKey ?? null]);
    }
    case "topic": {
      if (!anchor.topicId) return null;
      const topic = await storage.getTopic(anchor.topicId);
      if (!topic) return null;
      return sha256([topic.name]);
    }
    default:
      return null;
  }
}

/** Читаемый ярлык якоря; `null`, если объект уже удалён. */
async function anchorLabel(anchor: ReviewAnchor): Promise<string | null> {
  switch (anchor.kind) {
    case "question": {
      if (!anchor.questionId) return null;
      const question = await storage.getQuestion(anchor.questionId);
      if (!question) return null;
      const topic = question.topicId ? await storage.getTopic(question.topicId) : undefined;
      const head = topic ? `Раздел «${topic.name}» · ` : "";
      return clamp(`${head}Вопрос «${question.prompt}»`, LABEL_MAX);
    }
    case "content-page": {
      if (!anchor.contentPageId) return null;
      const page = await storage.getContentPage(anchor.contentPageId);
      if (!page) return null;
      return clamp(`Страница «${contentPageTitle(page)}»`, LABEL_MAX);
    }
    case "topic": {
      if (!anchor.topicId) return null;
      const topic = await storage.getTopic(anchor.topicId);
      if (!topic) return null;
      return clamp(`Раздел «${topic.name}»`, LABEL_MAX);
    }
    case "start":
      return "Стартовый экран";
    case "results":
      return "Экран итогов";
    case "test":
      return "Тест в целом";
  }
}

/** Ярлык и пин одним обращением — то, что пишется в комментарий при создании. */
export async function describeAnchor(anchor: ReviewAnchor): Promise<AnchorSnapshot> {
  const [contextLabel, pinnedContentHash] = await Promise.all([
    anchorLabel(anchor),
    anchorContentHash(anchor),
  ]);
  return { contextLabel, pinnedContentHash };
}

/**
 * Устарел ли комментарий: пин разошёлся с текущим содержимым. Пустой пин означает
 * «следить не за чем» — такие комментарии устаревшими не помечаются никогда.
 */
export async function isAnchorStale(anchor: ReviewAnchor, pinned: string | null): Promise<boolean> {
  if (!pinned) return false;
  const current = await anchorContentHash(anchor);
  return current !== null && current !== pinned;
}

/**
 * Когда менялось ревьюируемое содержимое якоря (issue 61): для «изменён после вашей отметки».
 *
 * Вопрос - `questions.content_changed_at` (пишется репозиторием, только когда движется хеш содержимого);
 * страница контента - `updated_at`. У темы дату брать нельзя: её `updated_at` двигается любой правкой вопросов
 * темы, а хеш темы - только название. У экрана и теста целиком содержимого нет. `null` = неизвестно.
 */
export async function anchorChangedAt(anchor: ReviewAnchor): Promise<Date | null> {
  switch (anchor.kind) {
    case "question": {
      if (!anchor.questionId) return null;
      return (await storage.getQuestion(anchor.questionId))?.contentChangedAt ?? null;
    }
    case "content-page": {
      if (!anchor.contentPageId) return null;
      return (await storage.getContentPage(anchor.contentPageId))?.updatedAt ?? null;
    }
    default:
      return null;
  }
}

/**
 * Время правки для строки «изменён ... после вашей отметки»: только если оно действительно ПОСЛЕ отметки.
 * Дата не позже отметки противоречила бы самой строке (бывает у страницы, чей `updated_at` двигают и правки
 * без смены содержимого), поэтому в таком случае времени нет - строка остаётся без него.
 */
export function changedAfter(changedAt: Date | null, approvedAt: Date): Date | null {
  return changedAt && changedAt.getTime() > approvedAt.getTime() ? changedAt : null;
}

/** Существует ли ещё объект якоря: от этого зависит, кликается ли переход. */
export async function isAnchorOrphaned(anchor: ReviewAnchor): Promise<boolean> {
  switch (anchor.kind) {
    case "question":
      return !anchor.questionId || !(await storage.getQuestion(anchor.questionId));
    case "content-page":
      return !anchor.contentPageId || !(await storage.getContentPage(anchor.contentPageId));
    case "topic":
      return !anchor.topicId || !(await storage.getTopic(anchor.topicId));
    default:
      return false;
  }
}
