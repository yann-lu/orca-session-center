// Dynamic "最近完成" window: non-archived completed cards from the last 3 days (72 hours).
import type { ReviewCard } from './protocol'

export const RECENT_COMPLETED_WINDOW_MS = 72 * 60 * 60 * 1000

/** Actual completion time, falling back to last update for legacy records without `completedAt`. */
export function recentCompletedAt(card: ReviewCard): number {
  if (typeof card.completedAt === 'number' && card.completedAt > 0) return card.completedAt
  return typeof card.updatedAt === 'number' && card.updatedAt > 0 ? card.updatedAt : 0
}

/** Whether a completed card falls inside the inclusive 72-hour window ending at `now`. */
export function isWithinRecentWindow(card: ReviewCard, now: number): boolean {
  const at = recentCompletedAt(card)
  return at > 0 && now - at <= RECENT_COMPLETED_WINDOW_MS
}
