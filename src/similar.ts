import type { EstimateRecord } from "./record.ts";

export interface SimilarTaskQuery {
  task: string;
  type: string;
  tags?: string[];
}

export interface SimilarTask {
  record: EstimateRecord;
  score: number;
}

const tokens = (text: string) =>
  new Set(text.toLowerCase().match(/[a-z0-9]+/g)?.filter((word) => word.length > 1) ?? []);

function overlap(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const word of left) if (right.has(word)) common++;
  return common / Math.sqrt(left.size * right.size);
}

/** Finds completed, non-outlier tasks with matching type, tags, and wording. */
export function findSimilarTasks(
  records: EstimateRecord[],
  query: SimilarTaskQuery,
  limit = 3,
): SimilarTask[] {
  const queryTags = new Set((query.tags ?? []).map((tag) => tag.toLowerCase()));
  const queryWords = tokens(query.task);
  return records
    .filter((record) => record.actual_min != null && record.actual_min > 0 && !record.outlier)
    .map((record) => {
      const taskScore = overlap(queryWords, tokens(record.task));
      const tags = new Set((record.tags ?? []).map((tag) => tag.toLowerCase()));
      const tagScore = overlap(queryTags, tags);
      const typeScore = record.type === query.type ? 1 : 0;
      const hasContentMatch = tagScore > 0 || taskScore > 0;
      const score = hasContentMatch ? 0.55 * typeScore + 0.3 * tagScore + 0.15 * taskScore : 0;
      return { record, score };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || (b.record.ts ?? "").localeCompare(a.record.ts ?? ""))
    .slice(0, Math.max(0, limit));
}
