---
sidebar_position: 12
---

# Connect Claude or ChatGPT to manage Interakt

An AI app can sign in to Interakt as you and work with your indexes, experiences and data sources through a chat. It acts as you and only within your role: it sees what you may see, and it can never do what your role does not allow.

This is **off by default**. An Admin turns it on under Settings, Features, as **AI apps: admin access**. Until then the sign-in addresses and the admin address answer "not found" to everyone, including callers with no token: while it is off the admin address behaves as if it did not exist.

## What the AI app can do

For now one thing, and it only reads: **Overview** lists the search indexes, search experiences, data sources and chat experiences your role may see, with their names and state. It never returns connection settings, keys, prompts or document contents. More tools, for setting things up, come later.

## Before you start

- An Admin has switched on **AI apps: admin access** (Settings, Features).
- Your Interakt server has `SECRETS_ENCRYPTION_KEY` and `AUTH_SECRET` set. If one is missing, Health shows **Sign-in for AI apps** as unhealthy and says what to set.
- Interakt is reachable on its public address over HTTPS, and Interakt knows that address from `NEXTAUTH_URL`, which a deployment already sets. It uses the first of `NEXTAUTH_URL`, `AUTH_URL` and `NEXT_PUBLIC_APP_URL` that is set (an empty value counts as not set), and `http://localhost:3000` when none is. The AI app is sent to this address to sign in.
- The admin address is `https://your-interakt.example/api/v1/admin/mcp`.

## Connect an AI app

- **Claude Code**: run `claude mcp add --transport http interakt https://your-interakt.example/api/v1/admin/mcp`, then run `/mcp` inside Claude Code and choose to sign in. Your browser opens on Interakt.
- **Claude (claude.ai and Claude Desktop)**: on a Team or Enterprise plan an organization Owner adds the connector for everyone (Organization settings, Connectors, Add custom connector, paste the admin address), then each person connects it and signs in to Interakt. On a personal plan you add it yourself under Connectors. Keep the suggested OAuth client, **Use Claude's published identity**: Interakt recognizes Claude and shows it as verified. claude.ai opens the Interakt sign-in in the same browser tab and returns to Claude after you click Allow.
- **ChatGPT Business**: turn on developer mode, add an MCP server with the admin address, choose OAuth, and sign in when asked. An Admin of the workspace does this for the workspace.

When the app asks you to sign in, Interakt opens in your browser. If you are not signed in to Interakt, you sign in first. You then see the name of the app, what it may do and how long it stays connected (until you disconnect it, you stop using it for 30 days, or a year has passed), and choose **Allow** or **Cancel**. An app that registered itself, rather than one Interakt knows, is marked **Not verified** and the screen says where it will send you (for example `chatgpt.com/connector/oauth/...`): continue only if you started the connection yourself, just now, from your own AI app. Claude's own registrations (from Anthropic's published addresses) are shown as verified. Any other app that calls itself Claude, ChatGPT, OpenAI, Anthropic or Interakt (or uses letters from another alphabet in its name) is shown as "An app that calls itself ..." and marked not verified, so a borrowed name does not look like the real app.

Apps sign in as public clients with PKCE: Interakt never issues or stores a client secret. The admin address accepts only `Authorization: Bearer <token>`.

## See and disconnect connected apps

This page (`/account/ai-apps`) keeps working even if an Admin later switches **AI apps: admin access** off, so apps that are still connected can always be removed. Only connections that still work are listed: one not used for 30 days no longer appears.

Open your user menu and choose **Connected AI apps**. Each connection shows the app, what it can do, when it was connected and when it was last active. **Disconnect** stops the app at once; it can connect again later.

A person who manages users (and only such a person) also sees the connections of the people whose accounts they may manage on the Users page, under **Connected AI apps**, and can disconnect any of them. (As elsewhere, only an Admin manages an Admin.) Changing a password, deactivating a user or deleting one disconnects all of their apps in the same step: if the deactivation is refused (for example for the last active Admin) their apps stay connected.

## How it stays safe

- Interakt keeps only hashes of tokens, codes and sessions, so a copy of its database can't be used to sign in as you.
- The app never sees your password. You sign in to Interakt, and the app gets a token that works only for the admin address.
- Every call is checked against your account at that moment. A deactivated account, a changed role or a disconnected app takes effect on the next call.
- A token lasts an hour and is renewed in the background. A connection that is not used for 30 days has to be made again, and every connection lasts at most a year before you are asked to allow it again.
- Every request is logged. One from a signed-in app is logged with who made it, which app, what kind of request it was (each message of a batch) and, for a tool call, which tool. One that is refused is logged with the reason: at the token check (with a label for the client address, never the address itself), or after sign-in for too many requests, a wrong method, or a body that is too large or not valid.
- A token only works while its connection exists: disconnecting stops every token at once.

## Firewalls

Claude connects to Interakt from Anthropic's servers, not from your computer. If a firewall protects your Interakt address, allow Anthropic's published outbound IP address ranges (find them in Anthropic's documentation). Claude Code runs on your own computer and needs no change. Apps that register themselves (for example Claude set to **Register automatically**, or ChatGPT) are limited per client address (10 registrations an hour), except from Anthropic's published range; for that to work, set `CLIENT_IP_SOURCE` explicitly (for one proxy in front: `forwarded-for:1`) so Claude's sign-ins aren't limited per address; until then every address, Claude's included, is held to the limit (Health checks it).

## If something goes wrong

- **The app says the address is not found**: the switch **AI apps: admin access** is off, or the address is wrong.
- **The app cannot sign in**: check Health for **Sign-in for AI apps**, and that the address Interakt uses (`NEXTAUTH_URL` if set, otherwise `AUTH_URL`, otherwise `NEXT_PUBLIC_APP_URL`) is the address people use to open Interakt.
- **You were signed out**: you were deactivated, your role changed, or an Admin disconnected the app. Connect again once that is sorted out.
