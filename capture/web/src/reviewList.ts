/**
 * Remembers the last search so a recording page can offer "Back to results" and Previous/Next through the same list,
 * across result pages: at either end of a page the neighbouring page is fetched with the same query.
 */
import { api } from './api';
import type { RecordingRow } from './types';

const KEY = 'rc-review-list';

export interface ReviewList {
  /** the search page's query string (Back to results) */
  params: string;
  /** the query sent to the API, with any "last N" window already fixed to dates, without page */
  query?: string;
  ids: number[];
  page?: number;
  pageSize?: number;
  total?: number;
}

export function saveReviewList(list: ReviewList) {
  try { sessionStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage unavailable */ }
}

export function loadReviewList(): ReviewList | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return v && Array.isArray(v.ids) ? v : null;
  } catch {
    return null;
  }
}

export const resultsUrl = (list: ReviewList | null) => (list && list.params ? `/recordings?${list.params}` : '/recordings');

/** Position of a recording in the whole result set (1-based), or null when it is not in the list. */
export function overallPosition(list: ReviewList | null, id: number) {
  const i = list ? list.ids.indexOf(id) : -1;
  if (!list || i < 0) return null;
  return { n: ((list.page || 1) - 1) * (list.pageSize || list.ids.length) + i + 1, total: list.total ?? list.ids.length };
}

/** Whether there is a recording before / after this one, on this page or another. */
export function hasNeighbour(list: ReviewList | null, id: number, dir: 1 | -1) {
  const pos = overallPosition(list, id);
  if (!pos) return false;
  return dir === 1 ? pos.n < pos.total : pos.n > 1;
}

/**
 * The recording before / after this one. Fetches the neighbouring result page when needed, saves it as the
 * current list (so Back to results opens that page) and returns the id, or null at the ends.
 */
export async function neighbour(list: ReviewList, id: number, dir: 1 | -1): Promise<number | null> {
  const i = list.ids.indexOf(id);
  if (i < 0) return null;
  const j = i + dir;
  if (j >= 0 && j < list.ids.length) return list.ids[j];
  if (!list.query || !list.page || !list.pageSize) return null;
  const page = list.page + dir;
  if (page < 1 || (list.total != null && (page - 1) * list.pageSize >= list.total)) return null;
  const q = new URLSearchParams(list.query);
  q.set('page', String(page));
  q.set('pageSize', String(list.pageSize));
  const data = await api.get<{ total: number; page: number; pageSize: number; rows: RecordingRow[] }>(`/api/recordings?${q}`);
  if (!data.rows.length) return null;
  const params = new URLSearchParams(list.params);
  if (page > 1) params.set('page', String(page)); else params.delete('page');
  params.delete('play');
  const ids = data.rows.map((r) => r.id);
  saveReviewList({ ...list, params: params.toString(), ids, page, total: data.total, pageSize: data.pageSize });
  return dir === 1 ? ids[0] : ids[ids.length - 1];
}
