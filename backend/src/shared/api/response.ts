// src/shared/api/response.ts

/**
 * Standardized API Response Builder
 * Provides consistent response format across all API endpoints
 */

import { NextResponse } from 'next/server';

import { isPublicRequest } from './public-route';
import { currentRequestId, requestIdFor } from './request-id';

import { AppError, type FieldError, INTERNAL_MESSAGE, codeForStatus } from '@/shared/errors/app-error';
import { failureLevel, isOurFailure, toAppError } from '@/shared/errors/to-app-error';
import { redactedDetails, redactedError, redactedForStorage } from '@/features/telemetry/log-content';
import { createLogger } from '@/shared/logger/logger';
import { fieldErrorsFromIssues } from '@/shared/validation/validation-messages';
import type { ZodError } from '@/shared/validation/zod';

const logger = createLogger('api');

export interface APISuccessResponse<T = any> {
    success: true;
    data: T;
    pagination?: {
        page: number;
        pageSize: number;
        totalPages: number;
        totalItems: number;
    };
}

/**
 * Every error response has this shape. message says what happened in plain words,
 * hint what to do, fields which form fields are wrong, details the technical part
 * (the provider, its status and its own message, redacted). requestId is on the
 * server log line for the error, so support can find it.
 */
export interface APIErrorResponse {
    success: false;
    code: string;
    message: string;
    /** Same as message; kept for clients that read error */
    error: string;
    hint?: string;
    fields?: FieldError[];
    details?: any;
    requestId: string;
}

interface ErrorBody {
    code: string;
    message: string;
    hint?: string;
    fields?: FieldError[];
    details?: unknown;
}

/** What visitors of the widget and API clients read when the server side failed */
export const PUBLIC_FAILURE_MESSAGE = 'The service is temporarily unavailable. Try again in a moment.';

function errorResponse(body: ErrorBody, status: number, requestId: string = currentRequestId()): NextResponse<APIErrorResponse> {
    return NextResponse.json(errorPayload(body, status, requestId), { status });
}

function errorPayload(body: ErrorBody, status: number, requestId: string): APIErrorResponse {
    const publicRequest = isPublicRequest();
    // Visitors of the widget and API clients don't get to see which service failed or how:
    // not its name, its hint or its details. The code and request id are kept for support.
    const internal = publicRequest && status >= 500;
    const message = internal ? PUBLIC_FAILURE_MESSAGE : body.message;
    // The public API documents per-field problems as details (OpenAPI ErrorResponse)
    const details = body.details ?? (publicRequest && body.fields?.length ? body.fields : undefined);
    return {
        success: false as const,
        code: body.code,
        message,
        error: message,
        ...(body.hint && !internal && { hint: body.hint }),
        ...(body.fields?.length && { fields: body.fields }),
        ...(details !== undefined && !internal && { details }),
        requestId,
    };
}

/**
 * Success response
 */
function success<T>(data: T, status: number = 200): NextResponse<APISuccessResponse<T>> {
    return NextResponse.json(
        {
            success: true,
            data,
        },
        { status }
    );
}

/**
 * Success response with pagination
 */
function successWithPagination<T>(
    data: T,
    pagination: {
        page: number;
        pageSize: number;
        totalPages: number;
        totalItems: number;
    },
    status: number = 200
): NextResponse<APISuccessResponse<T>> {
    return NextResponse.json(
        {
            success: true,
            data,
            pagination,
        },
        { status }
    );
}

/**
 * Error response for anything thrown. Errors we recognise (AppError, the feature
 * errors, provider errors) answer with their own status, message and hint; others
 * get a generic message. A string is our own message and is shown as it is.
 * status is used when the error doesn't carry one of its own; logContext is added to
 * the log line (say, which operation failed).
 */
function error(err: unknown, status: number = 500, logContext?: Record<string, unknown>): NextResponse<APIErrorResponse> {
    const described = describeError(err, status, logContext);
    return NextResponse.json(described.body, { status: described.status });
}

const REFUSAL_STATUS = { NOT_FOUND: 404, BAD_REQUEST: 400, CONFLICT: 409 } as const;
type RefusalCode = keyof typeof REFUSAL_STATUS;

/**
 * A refusal decided from a caught error (its message said "not found", say): the same
 * answer as notFound, badRequest or conflict, logged once with the error as its cause.
 * The message is the error's own unless one is given. A cause that is ours to fix (an
 * AI model that is gone) is logged as an error.
 */
function refused(
    cause: unknown,
    refusal: RefusalCode | { code: RefusalCode; message?: string; details?: unknown },
    logContext?: Record<string, unknown>
): NextResponse<APIErrorResponse> {
    const { code, message = cause instanceof Error ? cause.message : String(cause), details } = typeof refusal === 'string' ? { code: refusal } : refusal;
    const status = REFUSAL_STATUS[code];
    return error(new AppError(message, { code, status, details, cause, ourSide: failureLevel(cause, 'warn') === 'error' }), status, logContext);
}

/**
 * The error body and status apiResponse.error answers with, logged the same way, for
 * answers that aren't a JSON response of their own (an error event in a stream).
 * logContext is added to the log line (say, which experience failed).
 */
export function describeError(
    err: unknown,
    status: number = 500,
    logContext?: Record<string, unknown>
): { status: number; body: APIErrorResponse } {
    const { answer, appError } = explain(err, status);
    const { requestId, message } = answer.body;

    // What the log keeps of the visitor's words follows the experience's telemetry level
    const experienceId = typeof logContext?.experienceId === 'string' ? logContext.experienceId : undefined;

    if (!appError) {
        if (answer.status >= 500) {
            const { text, marker } = redactedForStorage(String(err), experienceId);
            logger.error(text, undefined, { ...logContext, requestId, ...marker });
        }
        return answer;
    }

    // An error when something on our side needs fixing; a warning when the request was wrong
    if (isOurFailure(appError, answer.status)) {
        const logged = redactedError(err instanceof Error ? err : new Error(String(err)), experienceId);
        const details = appError.details === undefined ? undefined : redactedDetails(appError.details, experienceId, { error: err });
        logger.error('Request failed', logged.error as Error, {
            ...logContext,
            requestId,
            code: appError.code,
            ...(details && { details: details.details }),
            ...(logged.marker ?? details?.marker),
        });
    } else {
        const said = redactedForStorage(message, experienceId, { error: err });
        const logged = redactedError(err, experienceId);
        logger.warn('Request rejected', {
            ...logContext, requestId, code: appError.code, message: said.text, err: logged.error,
            ...(said.marker ?? logged.marker),
        });
    }

    return answer;
}

/**
 * The answer describeError gives, without logging it: for a failure logged where it
 * happened, at its own level (a turn that ran out of time is a warning, though it is a 504).
 */
export function describeUnloggedError(err: unknown, status: number = 500): { status: number; body: APIErrorResponse } {
    return explain(err, status).answer;
}

/** The answer to err, and the AppError it was read as (none for a string, our own message) */
function explain(err: unknown, status: number): { answer: { status: number; body: APIErrorResponse }; appError?: AppError } {
    // The same id the failure was recorded with elsewhere (a job on the index)
    const requestId = typeof err === 'string' ? currentRequestId() : requestIdFor(err);

    if (typeof err === 'string') {
        return { answer: { status, body: errorPayload({ code: codeForStatus(status), message: err }, status, requestId) } };
    }

    const appError = toAppError(err);
    const recognised = appError.code !== 'INTERNAL_ERROR';
    // Our setup at fault (a disabled provider, a missing model) is the request's fault to an
    // admin, but to a visitor or API client the service is unavailable
    const ourSetup = appError.ourSide && appError.status < 500 && isPublicRequest();
    const finalStatus = !recognised ? status : ourSetup ? 503 : appError.status;
    const message = recognised
        ? appError.message
        // The caller chose a 4xx for this error: its message is meant for the user
        : finalStatus < 500 && err instanceof Error ? err.message : INTERNAL_MESSAGE;

    return {
        appError,
        answer: {
            status: finalStatus,
            body: errorPayload(
                {
                    // The real code (PROVIDER_DISABLED) would say what's misconfigured; the log line keeps it
                    code: recognised && !ourSetup ? appError.code : codeForStatus(finalStatus),
                    message,
                    hint: appError.hint,
                    fields: appError.fields,
                    details: appError.details,
                },
                finalStatus,
                requestId
            ),
        },
    };
}

/**
 * Validation error (Zod): 400 with each field's code and message. With logContext the
 * refusal is also logged as a warning (as refused() does), with that context.
 */
function validationError(zodError: ZodError, logContext?: Record<string, unknown>): NextResponse<APIErrorResponse> {
    if (logContext) return error(zodError, 400, logContext);
    return errorResponse(
        {
            code: 'VALIDATION_ERROR',
            message: 'Some values are not valid',
            fields: fieldErrorsFromIssues(zodError.issues),
        },
        400
    );
}

/**
 * Not found error
 */
function notFound(message: string = 'Resource not found'): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'NOT_FOUND', message }, 404);
}

/**
 * Bad request error
 */
function badRequest(message: string): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'BAD_REQUEST', message }, 400);
}

/**
 * Unauthorized error
 */
function unauthorized(message: string = 'Unauthorized'): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'UNAUTHORIZED', message }, 401);
}

/**
 * Forbidden error
 */
function forbidden(message: string = 'Forbidden'): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'FORBIDDEN', message }, 403);
}

/**
 * Too many requests (429): when to try again, in seconds, in the body and in Retry-After
 */
function tooManyRequests(retryAfter: number, message: string = 'Rate limit exceeded'): NextResponse<APIErrorResponse & { retryAfter: number }> {
    return NextResponse.json(
        { ...errorPayload({ code: 'RATE_LIMIT_EXCEEDED', message }, 429, currentRequestId()), retryAfter },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
    );
}

/**
 * Conflict error (409)
 *
 * `details` carries machine-readable context about what conflicted — e.g. the
 * list of things blocking a delete — so the client can render it rather than
 * only showing the message.
 */
function conflict(message: string, details?: any): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'CONFLICT', message, details }, 409);
}

/**
 * Internal server error
 */
function internalError(message: string = 'Internal server error'): NextResponse<APIErrorResponse> {
    return errorResponse({ code: 'INTERNAL_ERROR', message }, 500);
}

// Export all response builders
export const apiResponse = {
    success,
    successWithPagination,
    error,
    refused,
    validationError,
    notFound,
    badRequest,
    unauthorized,
    forbidden,
    tooManyRequests,
    conflict,
    internalError,
};