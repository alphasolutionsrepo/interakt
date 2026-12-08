// src/features/search-experience/summary-daily-cap.ts

/**
 * The daily cap on a search experience's AI summaries: requestsPerDay (default 5,000), for the
 * whole experience and every caller (visitors with its token, the admin playground, AI apps trying
 * it), counted per calendar day in UTC. The search itself is never capped.
 *
 * Every path that makes a summary calls refuseOverDailyCap before it starts the model call. A summary
 * that is reused from a stored answer or joins one being written makes no model call and is not counted
 * (the PreparedSummary says which: needsNewCall). A counted summary that then ends without reaching the model
 * (no place free for it in time: SUMMARY_BUSY) is given back (whenNoModelCall). The count is
 * kept in memory and synced in the background (dailyCounter), so this adds no database step.
 */

import { DEFAULT_RATE_LIMIT_CONFIG } from './search-experience.types';

import { dailyCounter } from '@/shared/cache/daily-counter';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('summary-daily-cap');

type CappedExperience = { id: string; rateLimitConfig?: { requestsPerDay?: number } | null };

/** The counter's name for an experience's summaries */
export const summaryScope = (experienceId: string): string => `summary:${experienceId}`;

/** The experience's daily cap */
export function summariesPerDay(experience: CappedExperience): number {
  return experience.rateLimitConfig?.requestsPerDay ?? DEFAULT_RATE_LIMIT_CONFIG.requestsPerDay;
}

/** The answer when the cap is reached: says what happened, when it starts again and where to change it */
export function dailyCapMessage(perDay: number): string {
  return `This search experience made its ${perDay.toLocaleString('en-US')} AI ${perDay === 1 ? 'summary' : 'summaries'} for today. Summaries start again at midnight UTC; searches keep working. An admin can raise the limit on the search experience's page.`;
}

export interface DailyCapRefusal {
  /** Seconds until midnight UTC, for Retry-After */
  retryAfter: number;
  message: string;
}

/**
 * Counts one summary for today when the summary needs a new model call (a reused or joined one counts nothing);
 * once the cap is reached it counts nothing and returns why
 */
export async function refuseOverDailyCap(experience: CappedExperience, summary: { needsNewCall: boolean; whenNoModelCall?: () => void }): Promise<DailyCapRefusal | null> {
  if (!summary.needsNewCall) return null;
  const perDay = summariesPerDay(experience);
  const scope = summaryScope(experience.id);
  const taken = await dailyCounter().take(scope, perDay);
  if (taken.allowed) {
    // A unit taken for a summary that then never reaches the model (no place free in time) is given back, once
    let given = false;
    summary.whenNoModelCall = () => {
      if (given) return;
      given = true;
      dailyCounter().give(scope, taken.day).catch((error: unknown) => logger.warn('A daily summary count could not be given back', { message: (error as Error)?.message }));
    };
    return null;
  }
  return { retryAfter: (taken as { retryAfter: number }).retryAfter, message: dailyCapMessage(perDay) };
}

/** Today's count for an experience, as far as this app copy knows it (the admin page) */
export async function summariesToday(experienceId: string): Promise<number> {
  return dailyCounter().today(summaryScope(experienceId));
}
