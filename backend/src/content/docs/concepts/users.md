---
sidebar_position: 21
---

# Users and roles

Interakt's admin dashboard is multi-user. Every user has one **role**, and the role decides what they can see and do. The **User Management** screen is where you add accounts, give each one a role, edit roles, and deactivate accounts when people leave.

## Where to find it
Sidebar → **Administration → User Management**. It has two tabs: **Users** and **Roles**.

## Users

### Stats cards
- **Total Users**, **Active**, **Inactive**, and **Admins**.

### Filters
- **Search** by name or email.
- **Role**: every role on the Roles tab.
- **Status**: Active or Inactive.

### Add User
Opens the create dialog: first and last name, email (used to log in), initial password, and **Role**. The role list shows every role; the ones you can't hand out are locked, with the reason (see [Who can give which role](#who-can-give-which-role)).

### Edit and deactivate
From the user's row. Changes to someone's role or status apply on their **next request**: Interakt reads each user's role and status on every request, so a deactivated user loses access on their next request, and a new role applies straight away.

## Roles

A role is a name and a set of permissions. Interakt ships with three, and adds a fourth, **Demo builder**, when you update:

| Role | What it can do |
|---|---|
| **Admin** | Everything, including users and roles, secrets, AI provider keys, and the demo and docs setup. Built in: it always holds every permission, including ones added in later versions, and can't be edited or deleted. |
| **Editor** | Builds and runs the search: experiences, indexes and documents, data sources, tools and MCP connections, prompts and knowledge, analytics and tracing settings, system settings, and the playgrounds. Views AI providers and background jobs. |
| **Viewer** | Read-only: experiences, indexes, data sources, tools, prompts and analytics. |
| **Demo builder** | Builds search and chat demos: indexes and documents, data sources, search and chat experiences with their tools, and the playgrounds. Can attach a stored key to a data source, with any address they enter, only when an Admin has marked that key for demo use; they never see the key in Interakt. |

Editor, Viewer and Demo builder are ordinary roles (if you already had a role called Demo builder, it is left as it was): rename them, change their permissions, or delete them. Add your own roles on the **Roles** tab with **Add Role**, for example an *Analyst* role with only the analytics permissions.

### Permissions

Permissions come in groups, each with a view permission and one to change things:

- **Experiences**: search experiences; chat experiences.
- **Data**: search indexes; documents (upload, edit, delete, reindex); data sources.
- **AI configuration**: tools and MCP connections; prompt templates, knowledge base and domain knowledge; AI providers and models. Viewing providers never shows their keys.
- **Testing and analytics**: the playgrounds and test buttons (these spend AI tokens); viewing analytics, conversations, traces and what the assistant remembers about visitors; asking the analytics assistant; changing analytics and tracing settings and dismissing tips.
- **System**: settings and background jobs; running jobs; managing secrets and ingestion keys; using keys marked for demos in data sources; users and roles; the demo and docs setup.

Tools, MCP connections, data sources and AI providers that use a secret from the vault can be set up or changed only by a role that can manage secrets. The one exception is a data source: a role that can *use keys marked for demos* may attach a stored key to an external index data source (Elasticsearch, Azure AI Search or Sitecore Search) when an Admin has switched on **Demo builders may use this** for that key on the Secrets page. For an external index the role can enter any address, with a key or without, except one inside a private network or a cloud service's own address (checked when the data source is saved and again each time Interakt connects to it, so a name that later points somewhere else is refused), and never sees the key in Interakt, so mark only keys meant for demos. Turning **Demo builders may use this** off later does not stop data sources that already use the key: the Secrets page then lists them, so you can change their key or remove them. It can't use a key in a tool, an MCP connection or an AI provider. Like any role that edits chat experiences, it can add a tool or MCP connection someone else set up to a chat experience, also one that uses a key: it never sees the key and can't change where it is sent. The same address rule covers an HTTP tool or MCP connection this role saves: it can call public addresses only, checked when it is saved and each time Interakt connects, and the limit stays on it when someone else edits it, until a person who manages secrets saves it. The role can rename or deactivate a tool or connection someone else pointed at a private address, but not change what it calls. An experience's access token goes to roles that can edit that kind of experience, and to roles that can use the playgrounds (which call the experience with it). The token and widget snippet on the experience's page are shown to roles that can edit it.

A permission to change something includes the one to see it, asking the analytics assistant includes viewing analytics, and using the playgrounds includes viewing indexes and experiences; the Roles dialog shows these as included. Editing an experience also lets a role load the lists its pickers choose from (for a chat experience the tools, MCP connections and prompt templates; for a search experience the indexes, their fields and the data sources, without connection settings), but not those items' own pages, documents or knowledge entries. A role that can't view tools, prompts or data sources gets these rows, in the lists and in an experience's own page, trimmed to what the pickers show: no connection settings, addresses, headers or prompt text. Running the demo and docs setup takes effect only together with the permissions for what it sets up: AI providers, settings, indexes and documents, data sources, experiences, tools and prompts.

The built-in Help Assistant and docs search work for every signed-in user. Only an Admin can build or rebuild them on Initial Setup, and only an Admin can change them, what the docs setup made for them (the docs data source with its tools and documents, and the docs search index), or a tool or index attached to them. Anything else an Admin connects to them, such as another data source or an MCP connection, keeps its usual permissions.

The sidebar shows each user the pages their role can open, and the server checks the role on every request.

## Who can give which role

Only an Admin creates, changes or deletes roles. Anyone with the *Manage users and give them roles within your own* permission can add users and give them roles, within one rule: **you can only give out what you have yourself**.

- You can give a role, or manage someone who has it, only when every permission in that role is also in yours.
- Only an Admin can make someone an Admin, or manage a user who is an Admin.
- You can't change your own role or deactivate yourself. Another user manager does that.
- Interakt always keeps at least one active Admin.

A role that can only manage users can't give much. Give user managers a role that also holds what they'll hand out, for example a *Team lead* role with the Editor permissions plus *Manage users*.

An Admin can delete a role once no user holds it.

## Changing your password

Account menu (top right) → **Change password**. Enter your current password and the new one.

## Deactivating a user

Deactivate from the user's row. An inactive user can't sign in, loses access on their next request, and keeps their history (analytics and traces stay attributed). Activate them again from the same row.

## Good practice

- **Two Admins.** Keep a second Admin account so someone can always manage users.
- **One account per person.** Analytics and traces are per user.
- **Least access.** Start people as Viewers and give more when they need it.

## Where to go next

- [Navigating the admin](../admin-tour/navigation): the layout of the dashboard your users will see.
- [Access tokens](access-tokens): separate from user logins, this is how *applications* authenticate.
