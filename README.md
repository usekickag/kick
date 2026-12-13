# Kick

Kick is an open-source, self-hosted personal agent. The web app includes Personal Kick with live steering, attachments, and a timed Direct slider. The core also exposes APIs for Virtual tools, searchable chat history, memory, skills, schedules, and project agents.

## Run locally

1. Install Bun 1.4.5, Docker with the Compose plugin, and Rust 1.88 or later for the native Direct bridge.
2. Run `bun run configure` to create a local `.env` with service tokens and a salted browser password hash. Save the generated browser password when setup displays it. On existing installs, rerun setup to add `KICK_BROWSER_TOKEN` for browser-only Direct access. Setup also migrates a legacy `KICK_WEB_PASSWORD` to a hash and preserves the password you sign in with.
3. Run `bun run start` to start Kick, its Virtual desktop, and the native Direct bridge. Open `http://127.0.0.1:3000` and sign in with your browser password. The API health check is at `http://127.0.0.1:3000/api/kick/health`.

4. Click your avatar and open **Providers & Models**. Choose **Add or replace API key**, pick a provider, save the key and select a model. Kick checks the model list and applies the change without restarting. Use localhost or HTTPS when entering credentials.

Keys saved in Settings are encrypted in the worker database with a key derived from `KICK_API_TOKEN`. They override the first matching preset endpoint in the server configuration. Rotating that token requires re-entering the keys. Protect the database and back up the token separately.

You can also configure models in `.env`. Use `KICK_MODEL_PROVIDER=openai` with your model name and API key for OpenAI. For an OpenAI-compatible provider, set `KICK_MODEL_PROVIDER=compatible`, `KICK_MODEL_BASE_URL`, and `KICK_MODEL`. Set `KICK_MODEL_API_KEY` when the endpoint requires it. Choose a model with support for tool calling.

Click the model name in the composer to search by name or ID. The provider menu lists only configured connections. Each provider has its own credentials and model catalog. OpenRouter shows eligible models for your key under a single OpenRouter entry. Custom OpenAI-compatible endpoints also accept exact model IDs when discovery is unavailable.

The original connection has ID `default`. Set `KICK_MODEL_PROVIDER_TITLE` to rename it and optionally set `KICK_MODEL_IDS` to a comma-separated list of allowed model IDs. To add connections, put a single JSON array in `KICK_MODEL_PROVIDERS` in your private `.env` and restart Kick.

```dotenv
KICK_MODEL_PROVIDERS='[{"id":"local","title":"Local","baseURL":"http://127.0.0.1:11434/v1"},{"id":"openai","type":"openai","baseURL":"https://api.openai.com/v1","apiKey":"REPLACE_WITH_YOUR_KEY"}]'
```

Give each connection a unique ID and a base URL without the final `/models`. The default type is `compatible` for Chat Completions. Use `openai` for the Responses API. An optional `models` array limits that connection to listed IDs in its catalog. Use `host.docker.internal` for host services from Compose. Compose mounts the provider array as a worker secret. The browser only receives display information and model metadata.

The effort slider appears when a model reports multiple reasoning levels. Selecting a model uses its default effort. Moving the slider saves your choice for future runs. Changes leave running tasks, provider URLs and keys untouched.

In the native UI preview, restart after editing `.env` to load the provider settings. A local Ollama endpoint uses `http://127.0.0.1:11434/v1` in the preview and `http://host.docker.internal:11434/v1` in Compose.

Kick’s `web_search` tool uses DuckDuckGo’s HTML search and returns titles, links, and short snippets. It needs no API key or Virtual desktop. Results are cached for 15 minutes and DuckDuckGo can return a verification challenge for automated requests.

Keep credentials in `.env`. Compose gives each service only the secret files it needs. Kick also accepts the corresponding `_FILE` settings for deployments that supply their own files. After changing credentials, run `docker compose up -d --force-recreate` and restart the Direct bridge if its token changed.

Run `bun run configure --set-web-password` to enter and confirm your own browser password in a hidden terminal prompt. Run `bun run configure --reset-web-password` to generate one. Change the decorative username shown on the sign-in page with `bun run configure --set-username "yourname"`. Each Kick server has one user account. Run `bun run restart` to apply changes. This recreates the Compose web service or restarts the Windows UI preview when present.

Open **Settings → Authentication** to change your password. This requires the current password and signs out all browser sessions. The new salted hash lives in the web authentication database. Keep that database when moving or restoring Kick. If it is lost, the password configured on the server applies again. Setting a new password with the CLI and restarting overrides an in-app change.

To set up passkeys locally, open `http://localhost:3000` and sign in with your password. Open **Settings → Authentication**, choose **Add Passkey**, and follow your browser’s prompt. Use **Use Passkey** on later visits to the same hostname. For remote sign-in, use an HTTPS domain configured with `KICK_WEB_ORIGIN`. Kick stores public credentials in the `kick_web_auth` Compose volume. Changing the password or API token revokes enrolled passkeys. Sign in with your password again to add a new one.

The generated configuration points to an OpenAI-compatible endpoint at `http://host.docker.internal:11434/v1`. Run your local provider separately, and make sure it accepts requests from Docker. The SQLite database lives in the `kick_state` Compose volume. The Virtual workspace and Chromium profile live in `kick_virtual`. Stop the services with `docker compose down` when you want to keep those volumes.

### Virtual browser sandbox

Virtual runs Chromium as the unprivileged `bun` user with its browser sandbox enabled. The Docker host must support unprivileged user namespaces. Compose loads [the Virtual seccomp profile](docker/chromium-seccomp.json) and drops all container capabilities. If the host blocks sandbox startup, browser actions fail. Keep the sandbox enabled when troubleshooting.

After upgrading, run `docker compose up -d --build` to install the pinned browser and apply the profile. A separately managed Virtual container also needs to be rebuilt and recreated with the same security options. After opening a page in Virtual, verify the renderer from a POSIX shell with `docker compose exec -T virtual bun - < docker/check-renderer.mjs`.

The profile is based on [Moby seccomp v0.3.0](https://github.com/moby/profiles/blob/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json) under the [Apache 2.0 license](docker/chromium-seccomp.LICENSE). Kick permits Chromium to create user, PID and network namespaces and to use `chroot` within its user namespace. Review these changes when refreshing the profile.

## Use the API

The base URL is `http://127.0.0.1:3000/api/kick`. For scripts, send `Authorization: Bearer <KICK_API_TOKEN>` on every request except health. Send JSON unless the route accepts a file. The API binds to loopback in the supplied Compose configuration.

The browser signs in with `POST /api/session` and `{ "password": "…" }`. The web service verifies it against the salted scrypt hash in `KICK_WEB_PASSWORD_HASH` or `KICK_WEB_PASSWORD_HASH_FILE`. Kick sends an HttpOnly session cookie that expires after 12 hours. `GET /api/session` returns the sign-in status. `DELETE /api/session` revokes the session and clears the browser cookie. Sessions live in the web service process, so restarting it or changing the password requires signing in again. For an HTTPS reverse proxy, set `KICK_WEB_ORIGIN` to the public origin and preserve its Host header.

| Route | Request or result |
| --- | --- |
| `GET /personal` | Opens Kick’s one persistent chat and returns its transcript, runs, and event cursor. |
| `POST /personal/messages` | Sends a message to the same Kick chat as Telegram. Use the same message fields as the route below. |
| `GET /projects` and `POST /projects` | List projects or create one with `{ "name": "Launch" }`. |
| `GET /projects/:id/agents` and `POST /projects/:id/agents` | List project agents or add an existing agent with `{ "agentId": "…" }`. |
| `PATCH /projects/:id` | Set `orchestratorAgentId` to a project member’s ID or `null` to clear the assignment. |
| `POST /projects/:id/messages` and `GET /projects/:id/chat` | Send a request to the assigned orchestrator and read the results in its existing chat. The request returns its `chatId` for the event stream. |
| `GET /projects/:id/exchanges` | Read recent requests and replies between project agents. |
| `GET /agents` and `POST /agents` | List agents or create a Team agent with `{ "name": "Research", "projectId": "…" }`. Each agent gets one chat. |
| `GET /agents/:id/chat` and `POST /agents/:id/chat/messages` | Read or send to an agent’s persistent chat. Its event stream is at `GET /agents/:id/chat/events`. |
| `POST /conversations` | Compatibility entry point that returns the existing Kick chat ID. |
| `POST /conversations/:id/messages` | Send a client-generated UUID as `id`, a `text` string, and optionally `mode` or `skillId`. `steer` is the default. Use `followup` to queue a separate run. |
| `GET /conversations/:id` | Returns the transcript, runs, and current event cursor. |
| `GET /conversations/:id/events?after=0` | Streams ordered events. Resume with `Last-Event-ID` or the `after` cursor. |
| `GET /conversations/:id/activity?after=0` | Returns a page of up to 200 activity events. |
| `POST /runs/:id/stop` | Stops the agent run. An already launched Direct command can still finish. |
| `GET /search?q=report` | Searches Kick’s chat. Add `agentId` to search a Team agent’s chat. |
| `GET\|POST /memory` | List or save a note. To save one in chat, start a message with `Remember that…`. Use `?agentId=…` on memory routes for a Team agent’s memory. |
| `PATCH\|DELETE /memory/:id` | Edit `{ "text": "…" }` or remove a note. |
| `GET\|POST /skills` | List or save a reusable skill with `name` and `markdown`. |
| `PATCH\|DELETE /skills/:id` | Update a skill or remove one that has no active or paused schedule. |
| `POST /schedules` | Send `title`, `prompt`, `cadence`, and timing fields. Optionally select a `mode`, `skillId`, or `agentId`. |
| `GET /schedules` and `GET /schedules/:id/history` | List schedules and inspect their occurrences. |
| `PATCH /schedules/:id` | Edit instructions, timing, notifications or limits, or set `status` to `paused`, `active`, or `canceled`. |
| `PUT\|GET /artifacts?path=inputs/source.txt` | Upload raw bytes or download a file in the Virtual workspace. |
| `POST /conversations/:id/direct` | From a signed-in browser, issue a host shell grant with `{ "seconds": 900 }`. Choose 1 to 3,600 seconds. Older browser clients can send `minutes` values of 10, 30, or 60. |
| `GET /conversations/:id/direct` | From a signed-in browser, inspect that session’s grant and commands still finishing. |
| `DELETE /direct/:grantId` | From the browser session that issued the grant, revoke it for new host commands. |
| `GET /direct/commands/:id` | From the browser session that issued the grant, inspect a host command’s status, output, and exit code. |

### Loops and persistent tasks

Ask Kick in chat to schedule a reminder, watch for a change, or keep working toward a goal.

- “Every weekday at 9 am, send me a summary of the latest releases.”
- “Check this page every 30 minutes for two days. Tell me when tickets go on sale, then stop.”
- “Research these ten options in batches of two, starting now and continuing every 15 minutes. Save the comparison in Virtual and only message me when it’s ready.”

Ask the same agent to list tasks, review recent checks, change instructions, pause, resume, or cancel. Each task saves progress in SQLite. When a goal needs an answer, Kick asks in chat and pauses. Tasks created in a private Telegram thread send alerts there as well as in the shared chat.

The worker and host must be online, but the browser can be closed. **Every check can use paid model tokens**, including quiet checks. Background tasks cannot use Direct or create more tasks. Watches can search the web, inspect pages and read Virtual files. Reports and goals can also work in Virtual. A pause stops further steps, though a tool already running may finish.

For the API, choose `mode` from `report` (default), `watch`, `goal`, or `heartbeat`. Set `notify` to `always`, `changes`, or `completion`. Limit runs with `maxRuns` or `until` (ISO timestamp with offset).

- Use `once` with `afterMinutes` for relative reminders.
- Use `interval` with `everyMinutes` (minimum 1). The first check runs after one interval unless you set a delay such as `afterMinutes: 0` for an immediate start.
- For `once`, `daily`, `weekdays`, or `weekly`, supply `time` (`HH:mm`) and optionally a start `date` (`YYYY-MM-DD`) and IANA `zone`. The start date selects the weekday for weekly schedules. Set `KICK_TIME_ZONE` to override the worker’s local zone (UTC in Compose).

After downtime, chat tasks, interval loops, watches and goals catch up once. Calendar reports created through the API record missed checks and skip ahead. An interrupted run pauses its task for review to avoid repeating an action whose outcome is unknown.

### Heartbeat

Heartbeats are **off by default**. Ask Kick in chat to “enable my heartbeat” for a check every 30 minutes, or specify an interval and scope. For example, “Check in once an hour for deadlines or unresolved plans we discussed. Only tell me when I need to act.” Ask “What did your last heartbeat check?”, “Pause my heartbeat”, or “Resume my heartbeat every two hours” to manage it.

Each agent can have one active or paused heartbeat. It reviews up to 12 recent messages, 8 saved memories, 12 active or paused tasks from that agent, and its previous checkpoint. It defers during conversation and for a minute afterward. It stays quiet by default and suppresses repeat alerts with the same change key. A watch is still the right choice for a specific page or condition.

Each check can use up to three model calls, including quiet checks. It can take two tool actions before returning a result. Public searches use DuckDuckGo. Heartbeats cannot use Direct, start other tasks or run skills.

Virtual access is a **separate toggle, off by default**. Tell Kick “Allow my heartbeat to use Virtual” or “Turn off Virtual for my heartbeat.” Enabling it makes the Virtual browser, files and shell available. Changing the toggle stops further steps of a pending check. An action already in progress may finish. The toggle persists when paused and does not change manual chat access.

Through the API use `mode: "heartbeat"`, `cadence: "interval"`, `everyMinutes`, a title and a prompt. Notifications use `changes`. Set `allowVirtual` to a boolean on create or via `PATCH /schedules/:id`. Schedule records return `heartbeat_virtual` as 0 or 1.

### Agent conversations

On upgrade, Kick consolidates older split conversations into its shared transcript and keeps their IDs as aliases. Web and Telegram share the personal transcript and can steer the same active run. Each Team agent created through the agent API gets a separate chat and memory.

Agents can ask for input from another agent in their project. For example, tell Research to ask the Reviewer for feedback. The Reviewer receives the question in its own chat, uses its own memory, and sends the reply back to Research’s run. Previously created agents can join a project through its agent endpoint. Kick can be added explicitly as a project peer using the agent ID `kick`.

The orchestrator is optional. Assign a project member and send it a goal through the project message route. It can delegate up to eight assignments per batch, collect replies, and summarize the completed work, artifact paths, and blockers in its own chat. It waits up to five minutes for a batch and reports unfinished assignments. If the summary fails, it returns the replies it already received. Project peers can consult each other when the project has no orchestrator.

## Connect Telegram

1. Create a dedicated bot with [BotFather](https://t.me/BotFather). Set `KICK_TELEGRAM_BOT_TOKEN` to its token and `KICK_TELEGRAM_OWNER_ID` to your numeric Telegram user ID in `.env`.
2. Run `docker compose up -d --force-recreate worker`. Kick receives updates over long polling, so it only needs outbound access to Telegram. If the bot already uses a webhook, remove that webhook before turning on Kick’s polling.
3. Open the bot’s private chat and send `/start`. Send more text to steer an active run, use `/next` followed by a request to queue it, or use `/stop` to stop the active run. If Direct is active, Telegram asks before applying the steering. **Yes** revokes Direct and sends your message to the same run. **No** discards the steering and keeps Direct active. The regular Telegram chat uses the same transcript and saved memory as the Kick tab on the web. Replies to Telegram requests go back to the requesting chat or topic, with stoppable drafts and rich final messages.

To find your numeric user ID, send the bot a private message before starting Kick and inspect `message.from.id` in the bot’s `getUpdates` response. Keep the bot token in your local configuration. [Telegram getUpdates](https://core.telegram.org/bots/api#getupdates)

Type the bot’s actual username and a question in any Telegram chat, for example `@your_kick_bot what is a meter?`. Select **Unpersonalized** to send the question with a generic assistant prompt. Kick posts a pending message in that chat and edits it with the answer. Only the configured owner can use the bot or select Kick’s inline answers.

Kick enables inline mode and full inline feedback using Bot API 10.5. If you configure those manually, enable both inline mode and 100% inline feedback so Kick receives the selection and can edit the posted message. [Bot settings](https://core.telegram.org/bots/api#setmysettings) · [Inline bots](https://core.telegram.org/bots/inline) · [AI bot features](https://core.telegram.org/api/bots/ai)

## Start the Direct bridge

On Windows, macOS, or Linux, `bun run start` launches the bridge on the host. To run it independently, use `bun run bridge`. The launcher reads the bridge token from `.env` and connects to the loopback web API. Change the loopback port with `KICK_BRIDGE_URL` if needed.

The bridge runs commands with your host account’s permissions, including access to files that account can read. It uses PowerShell on Windows and your configured shell on macOS and Linux. The bridge and worker authenticate each request and response with `KICK_BRIDGE_TOKEN`, which stays off the wire. When upgrading an existing deployment, update the worker and stop the old bridge before starting the rebuilt bridge.

A grant applies to the current or next manual run owned by the signed-in browser session. Steering from Telegram, an API-token client, or another browser session revokes the current run's grant and the run continues in Virtual. The owning browser session can explicitly enable Direct again for a browser-owned run. Runs started through connectors, schedules, or delegation use Virtual. Sign-out also revokes the grant. If the web service goes away, the worker stops accepting new Direct commands after 20 seconds without a session renewal. Commands the bridge already started can finish.

## Container security updates

The shared Docker build installs Debian updates for web, worker and Virtual. To refresh packages even when Docker has cached the base layer, run `docker compose build --no-cache` followed by `docker compose up -d`.

CI checks the installed Debian package versions in each service and scans the three built images with Grype. Fixable high or critical findings fail the build. Dependabot checks Docker, GitHub Actions, Bun and the Rust bridge weekly.

## Verify the core

With Bun 1.4.5, run `bun install --frozen-lockfile`, `bun run build`, `bun run test`, and `cargo test --manifest-path bridge/Cargo.toml`. Bun manages dependencies, scripts, the worker, and test suites. The API tests use real SQLite and loopback HTTP. They exercise separate messages, live steering, event replay, scheduled run admission, and Direct expiry. To run the native host integration test, build the bridge and set `KICK_TEST_BRIDGE_BIN` to its executable path before running the core tests.

Before tagging a release, run the same shell check on Windows, macOS, and Linux. On a working Docker installation, run a clean Compose build, upload a sample file, ask a tool-capable model to make a report in Virtual, then download the artifact. Repeat with the hosted and local providers you intend to support.
