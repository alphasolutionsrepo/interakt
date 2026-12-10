// app/api/v1/search/[slug]/summarize/route.ts

/**
 * AI Summary API Route (by slug)
 *
 * Generate AI-powered summaries from search results.
 * Supports both access token auth (X-Access-Token) and session auth (for playground).
 * The summary itself is the public summarize stream (createSummaryStream); this route
 * only adds session auth and the playground's trace switch.
 *
 * POST /api/v1/search/:slug/summarize
 */

import { NextRequest } from 'next/server';


import { withAnalyticsSource } from '@/features/analytics/analytics-source-context';
import { searchSummaryAccess } from '@/features/auth/public-access';
import { authenticateTokenOrSession } from '@/features/auth/token-or-session';
import { prepareSummary } from '@/features/chat/summary-stream';
import { publicApiRoute } from '@/features/feature-switches/gate';
import * as repository from '@/features/search-experience/search-experience.repository';
import { summarizeAPIRequestSchema } from '@/features/search-experience/search-experience.schemas';
import { refuseOverDailyCap } from '@/features/search-experience/summary-daily-cap';
import type { SummarizeAPIRequest } from '@/features/search-experience/search-experience.types';
import { runWithTelemetryLevel } from '@/features/telemetry';
import { readJsonBody } from '@/shared/api/read-json-body';
import { apiResponse } from '@/shared/api/response';
import { AppError } from '@/shared/errors/app-error';
import { ZodError } from '@/shared/validation/zod';

async function post(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;

  try {
    // 1. Get search experience by slug
    const baseExperience = await repository.getSearchExperienceBySlug(slug);

    if (!baseExperience) {
      return apiResponse.notFound('Search experience not found');
    }

    if (!baseExperience.isActive) {
      return apiResponse.error(new AppError('Search experience is not active', { code: 'INACTIVE', status: 403 }), undefined, { operation: 'summarizeBySlug', slug });
    }

    // Get experience with indexes for AI config
    const experience = await repository.getSearchExperienceWithIndexes(baseExperience.id);
    if (!experience) {
      return apiResponse.notFound('Search experience not found');
    }

    // 2. Check if AI summary is enabled
    if (!experience.aiConfig.enabled || !experience.aiConfig.summary.enabled) {
      return apiResponse.error(new AppError('AI summarization is not enabled for this search experience', { code: 'AI_UNAVAILABLE', status: 403 }), undefined, { operation: 'summarizeBySlug', slug });
    }

    // 3. Authenticate: the experience's access token, or an admin session. Admin
    //    summaries are not traced unless the request asks for it (then in full).
    const { caller, refused, analyticsSource } = await authenticateTokenOrSession(request, searchSummaryAccess(experience));
    if (!caller) {
      return refused ?? apiResponse.unauthorized('Unauthorized');
    }
    const isAdmin = caller === 'admin';

    // 4. Parse and validate request
    const body = await readJsonBody(request);
    const validated = summarizeAPIRequestSchema.parse(body);
    const trace = (body as { trace?: unknown })?.trace === true;

    // A visitor's summary may be a stored or running one; the admin playground always runs fresh (a signed-in admin,
    // or a token call the Test page marks as the admin's). The daily cap counts every new model call, the admin
    // playground's too; the admin is told where to raise it
    const summary = await prepareSummary(experience, validated as SummarizeAPIRequest, { fresh: isAdmin || analyticsSource === 'admin_test' });
    const overCap = await refuseOverDailyCap(experience, summary);
    if (overCap) return apiResponse.tooManyRequests(overCap.retryAfter, overCap.message);

    // 5. Same summary stream as the public summarize API
    // The summary's model call records where it came from (the stream starts inside this)
    const createStream = () => withAnalyticsSource(analyticsSource, () => summary.stream());

    const stream = isAdmin
      ? runWithTelemetryLevel(trace ? 'full' : 'off', createStream)
      : createStream();

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  } catch (error) {
    if (error instanceof ZodError) return apiResponse.validationError(error);
    return apiResponse.error(error, undefined, { slug, operation: 'summarizeBySlug' });
  }
}

export const POST = publicApiRoute(post);
