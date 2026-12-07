// src/shared/errors/query-error.ts

/**
 * A query's error as Drizzle wraps it (DrizzleQueryError: "Failed query: <sql>\nparams: <values>",
 * with query and params as fields). Checked by its shape, not its class: a route bundled with its
 * own copy of drizzle-orm (Next.js can load a module once per route) throws one that isn't an
 * instance of ours, and this file stays free of imports so the browser can use error-detail.
 */
export function isQueryError(err: Error): boolean {
    const e = err as Error & { query?: unknown; params?: unknown };
    return typeof e.query === 'string' && Array.isArray(e.params) && typeof err.message === 'string' && err.message.startsWith('Failed query: ');
}

/**
 * A query error's message or stack with the values it was sent left out: they are the data
 * (a preview link's token, an access token, an email), while the query text says what failed.
 * Only how many there were is kept. Any other text is returned as it is.
 */
export function withoutQueryValues(err: Error, text: string): string {
    if (!isQueryError(err)) return text;
    const params = (err as Error & { params: unknown[] }).params;
    const leftOut = `\nparams: (${params.length} left out)`;
    let written: string;
    try {
        // As Drizzle writes them into the message
        written = `\nparams: ${params}`;
    } catch {
        return text.replace(/\nparams: [\s\S]*/, leftOut);
    }
    return text.split(written).join(leftOut);
}
