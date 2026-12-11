---
sidebar_position: 12
---

# Connect Claude or ChatGPT to manage Interakt

An AI app can sign in to Interakt as you and work with your indexes, experiences and data sources through a chat. It acts as you and only within your role: it sees what you may see, and it can never do what your role does not allow.

This is **off by default**. An Admin turns it on under Settings, Features, as **AI apps: admin access**. Until then the sign-in addresses and the admin address answer "not found" to everyone, including callers with no token: while it is off the admin address behaves as if it did not exist.

## What the AI app can do

**Overview** lists the search indexes, search experiences, data sources and chat experiences your role may see, with their names and state. It never returns connection settings, keys, prompts or document contents. **Request write access** gives you a code so that the app may make changes (see "Granting write access" below).

With these tools an AI app can build an index from a data file, within your role and only while **Managed indexes** is on in Settings, Features:

- **Suggest fields** (reads only) looks at some sample documents and suggests the fields, with a type and the reason for each. It saves nothing.
- **Create index** makes a keyword index with the fields you chose, each linked to the place its value is read from in your documents, so the fields are filled when documents are loaded. It is marked as a demo made by that app, so it can be found and cleaned up later. It needs the permission to edit search indexes.
- **Load documents** adds documents to an index, up to 500 at a time, and says which fields came out empty. It works on any index your role may change, and needs the permission to upload documents.
- **Make upload link** is for a file too big to send in the chat (more than about 80 KB). The app gives you a link; open it while signed in to Interakt, choose the .json file (up to 10 MB) and its documents are added to the index. The link works once, for 30 minutes, and only for you. If it does not work, ask the app for a new upload link. It works on any index your role may change, and needs the permission to upload documents.
- **Check index** shows how many documents an index holds, how full each field is and whether a reindex is due, and, once you have granted write access, one sample document. It only reads.
- **Change field** changes a field's type, whether it is searched, a filter or shown, or where its value is read from. It works on any index your role may change, and needs both the permission to edit search indexes and to upload documents. Changing a type or a search setting rebuilds the whole index.

With this tool an AI app can connect a search index that lives somewhere else, within your role:

- **Connect external index** connects an Elasticsearch, Azure AI Search or Sitecore Search index as a data source, marks it as a demo made by that app, checks the connection and lists the fields it found. You never give the app a key: store the key first on the **Secrets** page and tell the app its name (for example `store_search_key`), or choose no key for an engine that needs none. If the key isn't stored yet, the app says so and nothing is saved. A person who manages secrets can use any stored key; a person with the **Demo builder** role can use only keys an Admin has marked **Demo builders may use this** on the Secrets page, with any public address they enter (an address inside a private network is for a person who manages secrets, and an address a cloud service keeps for itself is never used; this is checked when the connection is made, not only when the data source is saved), so mark only keys meant for demos. If the engine can't be reached, the index isn't found at that address, or the engine refuses the key for searching, nothing is kept and the app is told why. A key that can search but not read the index's fields (a query key) is kept, with a note that no fields were found and that they can be set by hand on the data source page. It needs the permissions to edit data sources and to use the playgrounds.

With these tools an AI app can put a search on that data, try it and hand it to you, within your role and only while **Search** is on in Settings, Features:

- **Create search experience** makes a search experience over the indexes and external indexes you point it at, marked as a demo made by that app. The fields shown for each result (title, description, link, image, price) are chosen from the field names unless the app is told which to use, and the app is told what it found no field for. An AI summary is off unless asked for; asking for one needs **AI summaries** on and a default chat model (Settings, System defaults), and otherwise nothing is created and the app says what to do. It needs the permission to edit search experiences.
- **Try search experience** searches an experience for a phrase, as the Test page does, and shows the number of results and the top five with their links. It changes nothing, and the search is counted as a test, not real traffic. It can also write the AI summary, but only when asked: that spends AI tokens, and each person can ask for 10 summaries a minute. Because it shows what your documents say, it works only on a connection you gave write access. It needs the permission to use the playgrounds, and **Playground** on.
- **Share search experience** gives you the code to paste into a web page and the page in Interakt where you manage the experience. It can also make a **preview page**: a link to a page of Interakt itself that shows the experience working, so the app can finish with "here is the demo" and the link, with nothing to paste anywhere. Anyone with the link can use the experience for 30 days (the answer says the end date), a new link replaces the old one, and turning it off ends the link at once. It can also turn the experience's own AI-app (MCP) address on or off: anyone with that address can search what the experience shows, and it works only while **AI apps (MCP)** is on. The code holds the experience's public access token, so the app gives it to you only. It needs the permission to edit search experiences, and the built-in help's experience stays Admin-only.

With these tools an AI app can also put an AI assistant on that data, within your role and only while **Chat** is on in Settings, Features:

- **Create chat experience** makes a chat experience that answers from the indexes and external indexes you point it at, marked as a demo made by that app, together with the data source an index needs and its tools (search, inspect, filter values and Find Record), made only where they are missing; tools that already exist are used as they are. Search and Find Record results are shown as cards, from the title, image, price and link fields found in the data. The assistant uses the system default chat model unless the app names one, and it can be told its name, tone, instructions and what it is best at. With topics, it answers only about those subjects and politely turns other questions away; that spends a few AI tokens once, when it is created, and needs a default embedding model. If it can't be created, everything made for it is removed again and the app says why. It needs the permissions to edit chat experiences and tools, and to edit data sources when an index needs a new data source.
- **Try search experience** also asks a chat experience a question (up to 1,000 characters) in a new conversation, and shows the answer, the tools it used with how many results each found, and the card layout it chose. Every question spends AI tokens, and each person can ask 10 a minute. It changes nothing and is counted as a test.
- **Share search experience** also gives the code for the chat widget and the page in Interakt where you manage a chat experience, and can make its preview page link in the same way (anyone with the link can chat with the assistant for 30 days, which uses AI tokens). A chat experience has no AI-app (MCP) address. It needs the permission to edit chat experiences, and the built-in help stays Admin-only.

## Reviewing and improving prompts

An AI app can help you review and improve the prompts Interakt's AI steps use (the Prompts page), within your role. Every change is a new version, the live version is never changed by accident, and you can compare how the versions performed.

- **List prompts** (reads only) lists every step, grouped as on the Prompts page (Chat experiences and Search experiences), with what it does, its live version (the one in use now, when it was saved) and how many versions it has. It needs the permission to view prompts.
- **Get prompt** (reads only) shows one version: its text, the variables it can use and which of them must stay in it, the sections meant to be edited, and the version history with the live one marked and who saved each (you, someone else, or shipped with Interakt). Name a version, or a step for its live version. It needs the permission to view prompts.
- **Compare prompt versions** (reads only) shows how each version of a step performed over 7, 30 or 90 days: answers, time to first words (median and 90th percentile), tokens, how many failed and, for the AI summary, how often it could not answer. It is the same as the Results by version card; admin test chats are left out unless asked for. If your Interakt has no analytics database, it says so: nothing is recorded to compare, which is not the same as nobody using the prompt. It needs the permission to view prompts.
- **Save prompt version** saves new text as a new version of a step, based on the version you name or the live one. Interakt checks the text as the Prompts page does and, if it is refused (a variable the step does not have, a required variable missing, a placeholder written wrongly, too long), the app is told in plain words what to fix and nothing is saved. A saved version is **not live**: Interakt keeps using the live version until an Admin makes the new one live. It needs the permission to edit prompts, and write access for the connection.
- **Make prompt version live** makes a saved version the live prompt of its step, for every experience that uses the step. Only an Admin can; anyone else is told so. It works in two steps, like clean-up: the app first asks, and Interakt changes nothing but shows the step, the version live now and the one that would become live, any warnings (for example a variable the step no longer fills, which renders as nothing) and how many lines differ (or that only their order or spacing changed); you confirm, and only then the app calls it again and the version goes live. Your confirmation works once, for 10 minutes, and only for that change: if the live version or the text changed in between, nothing is changed. To go back, make the earlier version live the same way. New answers use the new version within about 30 seconds. It needs write access for the connection.

A good order is: **Get prompt**, **Compare prompt versions** to see where the live one falls short, **Save prompt version** with the improved text, then ask an Admin to make it live and compare again after it has been used for a while. The activity record shows the step and the version number, never the prompt text.

## A plan before anything is made

When an AI app connects, Interakt tells it to show you a short plan and wait for your yes before it makes anything or loads data into an index: what it will make and its name, where the data comes from (and which data it loads), the search engine, the fields and what each is used for, whether an AI summary or a chat model is used (these use AI tokens), and what will be shared.

**Create index**, **Create search experience** and **Create chat experience** can each be asked for a preview. A preview makes nothing, is not written to Activity, and works before you have given the connection write access; making what it shows still needs write access. It answers with what would be made, the choices Interakt made for you (for example which fields are searched, filtered and shown, or which fields a result shows) and the ones you can change. If your Interakt has more than one search engine, the preview of an index names them and the default, and the app can make the index on the one you choose; with one engine it says so. An index that lives on another server is connected with **Connect external index** instead.

You can ask for the plan at any point: tell the app "show me a preview first".

## Ready-made demo plans

**Demo recipes** (reads only) gives the app step-by-step plans for the demos people ask for most: search over a JSON file, search over an index that lives on another server, and a chat assistant over either. Each plan lists the tools to call in order and where to ask you something (the demo's name, the sample data, whether you want an AI summary). The plans offered are the ones your role and the switched-on features allow, and the app is told why the others are not available. Apps that show prompts also list each plan as a prompt (named `recipe_` and the plan, such as `recipe_search-from-json`), a ready-made starting point you can pick. A plan only names tools: each tool still checks your role and needs write access as usual.

## Cleaning up a demo

Give every item of one demo the same demo name, and **Clean up demo** removes them together once the demo is over. That includes a chat experience and the tools made for it, which go before the data source and index they use; a tool that a chat experience outside the demo still uses is kept, and so are its data source and index. **Overview** lists the demos you made, with how many items of each kind.

It works in two steps, because it deletes:

1. The app calls it with the demo's name. Nothing is removed. It lists what it would remove and what it would keep, with the reason for each, and asks you to confirm. Your confirmation works once, for 10 minutes, on that connection and for exactly that list.
2. After you confirm, the app calls it again. If anything changed in between, or the confirmation is too old or already used, nothing is removed and the app shows you the list again. You never type anything.

It removes only your own demos, from any of your connections. An Admin can name the person (by email) to clean up that person's demo of that name, and only that one; an Admin whose own demos have no such name is told how many other people have one, never who. A confirmation that clean-up refuses is used up: the app shows you the list again. Each item still needs the permission its own delete needs, and the built-in help stays Admin-only. It keeps, and says why, an item your role may not delete, one someone else changed since the demo made it, a search index that holds someone else's work (documents another person or an ingestion key loaded, an ingestion key that can still write to it, domain knowledge someone else added or changed), an experience that is in use (its AI-app link is on, its preview page link has not run out, it has allowed origins, or a search experience has had real searches), a search index that a search experience still uses, and a data source that a search experience or tool still uses. If one item cannot be removed, the others still are, it says which was kept and to try again, and Activity records the clean-up as failed with how many were removed. If everything ends up kept, that is an answer, not an error: it says what was kept and why. Tags left for items that were deleted elsewhere are cleared with it, and an hourly job clears the rest. The activity record shows the counts and the demo's name only.

The built-in help's index stays Admin-only, as in Interakt itself. Every change is written to the activity record, with counts and names but never what a document says, a key's name or an address.

## Before you start

- An Admin has switched on **AI apps: admin access** (Settings, Features).
- Your Interakt server has `SECRETS_ENCRYPTION_KEY` and `AUTH_SECRET` set. If one is missing, Health shows **Sign-in for AI apps** as unhealthy and says what to set.
- Interakt is reachable on its public address over HTTPS, and Interakt knows that address from `NEXTAUTH_URL`, which a deployment already sets. It uses the first of `NEXTAUTH_URL`, `AUTH_URL` and `NEXT_PUBLIC_APP_URL` that is set (an empty value counts as not set), and `http://localhost:3000` when none is. The AI app is sent to this address to sign in.
- The admin address is `https://your-interakt.example/api/v1/admin/mcp`. **Connected AI apps** in your user menu shows your Interakt's address, with a button to copy it.

## Connect an AI app

- **Claude Code**: run `claude mcp add --transport http interakt https://your-interakt.example/api/v1/admin/mcp`, then run `/mcp` inside Claude Code and choose to sign in. Your browser opens on Interakt.
- **Claude (claude.ai and Claude Desktop)**: on a Team or Enterprise plan an organization Owner adds the connector for everyone (Organization settings, Connectors, Add custom connector, paste the admin address), then each person connects it and signs in to Interakt. On a personal plan you add it yourself under Connectors. Keep the suggested OAuth client, **Use Claude's published identity**: Interakt recognizes Claude and shows it as verified. claude.ai opens the Interakt sign-in in the same browser tab and returns to Claude after you click Allow.
- **ChatGPT Business**: turn on developer mode, add an MCP server with the admin address, choose OAuth, and sign in when asked. An Admin of the workspace does this for the workspace.

When the app asks you to sign in, Interakt opens in your browser. If you are not signed in to Interakt, you sign in first. You then see the name of the app, what it may do and how long it stays connected (until you disconnect it, you stop using it for 30 days, or a year has passed), and choose **Allow** or **Cancel**. Every app, verified or not, gets the same advice: only continue if you started this from your own app just now, and if someone sent you the link, choose **Cancel**. The screen also says the app is read-only at first: to grant write access you enter a 6-digit code that the app shows you. An app that registered itself, rather than one Interakt knows, is marked **Not verified** and the screen says where it will send you (for example `chatgpt.com/connector/oauth/...`): continue only if you started the connection yourself, just now, from your own AI app. Claude's own registrations (from Anthropic's published addresses) are shown as verified. Any other app that calls itself Claude, ChatGPT, OpenAI, Anthropic or Interakt (or uses letters from another alphabet in its name) is shown as "An app that calls itself ..." and marked not verified, so a borrowed name does not look like the real app.

Apps sign in as public clients with PKCE: Interakt never issues or stores a client secret. The admin address accepts only `Authorization: Bearer <token>`.

## Granting write access

Every connection starts out read-only: the app can view your Interakt setup but can't change anything. This protects you from a link someone else sends you: if a colleague started a connection in their own AI app and sent you the sign-in link, clicking **Allow** would connect their app as you. So a connection that wants to change something needs a 6-digit code that only the AI app that holds it can show, and that you enter in Interakt:

1. In the AI app, ask it to request write access (it calls the **Request write access** tool), or ask it to do something that changes Interakt, such as creating an index from a data file. It shows a code such as `482-913` and says where to enter it. The code expires in 10 minutes.
2. In Interakt, click your initials at the top right and choose **Connected AI apps**. The AI app also gives you the page's address. The connection says **Read-only · code pending**. Enter the code under **Code from** the app and choose **Grant write access**. Only enter a code shown in your own AI app: if someone sent you a code, don't enter it.
3. The connection now says **Write access**, with when it was granted and when it ends. A wrong code is refused; after 5 wrong codes the code is void and the app has to show a new one.

Write access lasts 30 days. After that the connection is read-only again: it keeps reading, and the next change asks for a new code.

Only the person the connection acts as can do this, not a user manager and not an Admin. To take it back, choose **Revoke write access**; the next change needs a new code. Disconnecting, changing the password and deactivating the person also remove it.

Every change an app makes as you, and every one it is refused, is written to the activity record: choose **Activity** on a connection to see the latest 20 (user managers see them on the Users page too). What an app did stays listed after you disconnect it, under **Activity of disconnected apps** on the same page; user managers see that of the people they manage on the Users page. The record keeps short plain descriptions, never keys or document contents, for a year.

## See and disconnect connected apps

This page (`/account/ai-apps`) keeps working even if an Admin later switches **AI apps: admin access** off, so apps that are still connected can always be removed. Only connections that still work are listed: one not used for 30 days no longer appears.

Open your user menu and choose **Connected AI apps**. Each connection shows the app, what it can do, whether it is read-only or has write access, when it was connected and when it was last active. **Disconnect** stops the app at once; it can connect again later.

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
