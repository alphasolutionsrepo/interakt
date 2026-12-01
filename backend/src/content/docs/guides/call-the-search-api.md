---
sidebar_position: 10
---

# Calling the search API directly

Most users put search in front of their site using the [drop-in search widget](../concepts/embed-widgets). If you're building a custom frontend or calling from a backend, you can call the search API directly with the experience's access token instead.

## The basics

Every search experience is served by one public endpoint:

```
POST /api/v1/search
```

The access token identifies the experience, so there is no slug in the path. Authenticate with the token:

```
Authorization: Bearer <your-token>
```

Or:

```
X-Access-Token: <your-token>
```

A complete request:

```bash
curl -X POST "https://admin.interakt.app/api/v1/search" \
  -H "Content-Type: application/json" \
  -H "X-Access-Token: YOUR_SEARCH_ACCESS_TOKEN" \
  -d '{"query":"denim jacket","page":1,"pageSize":20}'
```

The response is `{ "success": true, "data": { ... } }`. Hits arrive as `data.results[].source`, with `total`, `pagination`, `facets` and the experience's `displayConfig` alongside.

## Why use the API instead of the widget

- **Custom frontend** — you've built your own search UI and want full control over rendering.
- **Server-side rendering** — you're calling search from your backend, not from the browser.
- **Mobile app** — there's no widget for mobile, so you call the API directly from your app code.
- **Programmatic searches** — automation, reports, batch jobs.

## What the API gives you

Same as the widget, but as raw JSON:

- Search hits with all configured fields.
- Facet counts.
- Pagination metadata.
- AI summary (if enabled on the experience), streamed from `POST /api/v1/summarize`.
- Highlights.

The display configuration is included so your frontend can format result cards consistently with whatever the widget would render.

## Choose the language of the AI summary

`POST /api/v1/summarize` takes an optional `language`, a language tag such as `da`, `nb`, `en` or `de-DE`. The summary is written in that language; only the language part of the tag is used, so `de-DE` and `de` are the same:

```json
{
  "query": "stekepande",
  "results": [{ "id": "p1", "index": { "id": "<index id>", "name": "products" }, "fields": { "title": "Stekepande i støpejern" } }],
  "language": "nb"
}
```

Without `language`, the summary is written in the language of the index the results came from, when all the results come from indexes set to the same language (an index set to *English*, *Standard* or *CJK* names none: the summary then follows the language of its results, which gives English for English pages). Otherwise the model matches the language of the search results. A tag that names no language, such as `und` (undetermined), is treated as if none was sent. An invalid tag is refused with a 400.

## Links to the supporting pages

The summary text is plain by default: a page that draws the text itself gets it unchanged. To get links to the pages the summary uses, send `"citations": "inline"` with the request (`"none"` is the default). The stream carries each page's title and address, so your own front end can show links with the page title as the link text, with no numbers:

1. A `sources` event comes first. It lists the results the summary was written from, each with `n` (the number the summary uses for it), `title`, `url` when the result has an address, plus `id`, `indexId` and `indexName`.
2. With `"citations": "inline"`, the summary text marks the pages it uses with their numbers in square brackets at the end of the sentence, for example `[2]` or `[1][3]`. Replace each marker with a link to that page, using its `title`. Without it the markers are left out of the text.
3. After the text, a `citations` event lists the pages the summary cited, in the order they first appear and each once: `n`, `id`, `title` and `url`. Use it for a "Sources" row. The `sources`, `citations`, `outcome` and `done` events are sent whichever way you ask, so a page that shows plain text can still list its sources.

The title comes from, in order: the `title` you send with the result, the experience's title field (see [Display configuration](../concepts/display-configuration)), then `title`, `name`, `heading` or `label` in the result's fields. The address works the same way with `url`, `link` or `href`. A title over 300 characters is shortened. Addresses that are not `http`, `https` or a relative path, and addresses over 2000 characters, are left out; the request still works. To make the links match what your page shows, send `title` and `url` with each result:

```json
{ "id": "p1", "index": { "id": "<index id>", "name": "pages" }, "fields": { "...": "..." }, "title": "Opening hours", "url": "/opening-hours" }
```

## When the results don't answer

When none of the results address the question, the summary says so instead of guessing. The stream sends `{"type":"outcome","outcome":"no_answer"}` and no text, and the final `done` event carries `"outcome": "no_answer"`. Show your normal results, and hide the summary box on `no_answer` (also if some text was already shown). The search itself is unaffected.

If the results cover only part of the question, the summary answers that part and says in one sentence what the results don't cover; that counts as answered. Related results, such as similar items in a shop, also count as answered.

Custom instructions set the length, format and tone of the summary. They don't turn off the links to pages or the no-answer reply.

Events, in order:

| Event | When | Fields |
|---|---|---|
| `sources` | First | `sources`: `id`, `indexId`, `indexName`, `title`, `n`, `url` |
| `outcome` | Before the first text, or instead of any text | `outcome`: `answered` or `no_answer` |
| `content` | While the summary is written | `text` (with `[n]` markers only when you ask for `"citations": "inline"`) |
| `outcome` | Rarely, after some text | `no_answer`: take the text so far back and show no overview. The last `outcome` is the one that counts |
| `citations` | After the text, when answered | `citations`: `n`, `id`, `title`, `url` |
| `done` | The end | `usage`, `messageId`, `outcome` |
| `error` | If something fails | `error`, `code` |

The stream ends with `[DONE]`. A client that ignores `outcome` and `citations` still gets the text, and no text when the results don't answer.

## Where to find the full request and response shape

The exact JSON shape evolves. Two living references that are always current:

- **The Playground.** Sidebar → **Test → Search** (Experience Search tab). The network panel of your browser dev tools shows the live request and response when you run a query — copy that.
- **The API reference** on the docs site — the full request and response schema of the public API.
- **The detail page** — each experience's access token, with a copy button, on its detail page.

## Common gotchas

- **CORS errors from the browser.** Add your origin to the experience's allowed origins.
- **HTTP 401.** Token wrong, expired, or for a different experience.
- **HTTP 429.** Rate-limited. Implement exponential backoff and respect the `Retry-After` header.
- **Empty results.** Confirm the index has data in **Test → Search**, and the experience is **Active**.
- **`partial: true` in the response.** One of the experience's sources failed while the others answered; check **Analytics → Traces** for which one.

## Where to go next

- [Embed widgets](../concepts/embed-widgets) — the easier path.
- [Access tokens](../concepts/access-tokens) — how auth works.
- [Search experiences](../concepts/search-experiences) — the experience's full configuration.
- [Frontend frameworks](../integrations/frontend/) — framework-specific guides (React / Next.js) showing this call wired into a real UI.
