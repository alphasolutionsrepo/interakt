---
sidebar_position: 11
---

# Use a search experience from Claude, ChatGPT and other AI apps

An AI app can search a search experience for you and answer from what it finds. Interakt does this over MCP (Model Context Protocol), a standard way for AI apps to use a tool. Each search experience can have its own MCP address.

It is **off by default**. Nothing is reachable until you turn it on for that experience.

## What the AI app can do

Two things, both read-only:

- **Search**: finds documents that match a question and returns each one with an id, a title, a link and a short snippet.
- **Get document**: returns the full text and details of one document the search found.

It can never change anything. It reaches the same sources the experience searches, and only the fields the experience shows. A field you keep out of search results stays out for AI apps too: on an Interakt index, switch off **Include in response** for the field; on an external data source, switch off **Retrievable** in the data source's field settings.

The AI app writes its own search words, so Interakt's query understanding (an AI model call) is not used for these searches. A semantic or hybrid index still turns the query into an embedding, as it does for any search. The experience's limits apply as usual, and its searches show up in Analytics as coming from an AI app.

## Turn it on

1. Open the search experience and find the **AI apps (MCP)** card.
2. Switch it on and confirm. Anyone who has the address can then search what the experience shows, without signing in, so turn it on only for content you are happy to share that way. The address is made from the experience's slug, so it is easy to guess: treat it as public.
3. Copy the address. It looks like `https://your-interakt.example/api/v1/mcp/your-experience`.

You can switch it off at any time, and it stops working at once. It also stops working while the experience is deactivated, and for the built-in help.

You need permission to edit search experiences to change this setting. An installation can also turn the whole feature off under Settings, Features, as **AI apps (MCP)**.

## Connect an AI app

Paste the address into the app. Each app words it a little differently:

- **Claude**: Settings, Connectors, Add custom connector. Paste the address and save.
- **ChatGPT**: turn on developer mode, add an MCP server, paste the address and choose No authentication.
- **Claude Code**: run `claude mcp add --transport http my-search https://your-interakt.example/api/v1/mcp/your-experience`.
- **Cursor**: add `{ "mcpServers": { "my-search": { "url": "https://your-interakt.example/api/v1/mcp/your-experience" } } }` to your `mcp.json`.

Then ask the app something your content can answer and watch it use the Search tool.

## Limits

Each caller can make 60 tool calls a minute, and the experience as a whole 300 a minute. Past that the app is told to wait and try again. Listing the tools does not count. Callers on the same network address share one count.

An experience can set its own numbers (`mcpPerMinute` and `mcpPerExperiencePerMinute` in its rate limits). Claude and ChatGPT call from their own servers, so many of their users can share one caller count: if their users are told to wait, raise `mcpPerMinute`.

## Good to know

- Web pages cannot call the address from a visitor's browser. It is meant for AI apps, which are not web pages.
- Anything an AI app reads from your content goes to the AI provider behind that app. Turn this on only for content you are comfortable sharing.
- Signing in (keys or accounts, so only some people can use the address) is not part of this yet.
