# Kick

Kick is an open-source, self-hosted personal agent. The web app includes Personal Kick with live steering, attachments, and a timed Direct slider. The core also exposes APIs for Virtual tools, searchable chat history, memory, skills, schedules, and project agents.

## Run locally

1. Install Bun 1.4.5, Docker with the Compose plugin, and Rust 1.88 or later for the native Direct bridge.
2. Run `bun run configure` to create a local `.env` with service tokens and a salted browser password hash. Save the generated browser password when setup displays it. Set your model settings in `.env`. On existing installs, rerun setup to add `KICK_BROWSER_TOKEN` for browser-only Direct access. Setup also migrates a legacy `KICK_WEB_PASSWORD` to a hash and preserves the password you sign in with.
3. Run `bun run start` to start Kick, its Virtual desktop, and the native Direct bridge. Open `http://127.0.0.1:3000` and sign in with your browser password. The API health check is at `http://127.0.0.1:3000/api/kick/health`.

Use `KICK_MODEL_PROVIDER=openai` with your model name and API key for OpenAI. For an OpenAI-compatible provider, set `KICK_MODEL_PROVIDER=compatible`, `KICK_MODEL_BASE_URL`, and `KICK_MODEL`. Set `KICK_MODEL_API_KEY` when the endpoint requires it. Choose a model with support for tool calling.

Click the model name in the composer to enter a different model ID for the configured provider. The selection is saved and applies to runs as they start. A model change leaves the provider URL and key in your server configuration. In the native UI preview, restart after editing `.env` to load the provider settings. A local Ollama endpoint uses `http://127.0.0.1:11434/v1` in the preview and `http://host.docker.internal:11434/v1` in Compose.

Kick’s `web_search` tool uses DuckDuckGo’s HTML search and returns titles, links, and short snippets. It needs no API key or Virtual desktop. Results are cached for 15 minutes and DuckDuckGo can return a verification challenge for automated requests.

Keep credentials in `.env`. Compose gives each service only the secret files it needs. Kick also accepts the corresponding `_FILE` settings for deployments that supply their own files. After changing credentials, run `docker compose up -d --force-recreate` and restart the Direct bridge if its token changed.

Run `bun run configure --set-web-password` to enter and confirm your own browser password in a hidden terminal prompt. Run `bun run configure --reset-web-password` to generate one. Change the decorative username shown on the sign-in page with `bun run configure --set-username "yourname"`. Each Kick server has one user account. Run `bun run restart` to apply changes. This recreates the Compose web service or restarts the Windows UI preview when present.

To set up passkeys locally, open `http://localhost:3000` and sign in with your password. Open **Account**, choose **Add Passkey**, and follow your browser’s prompt. Use **Use Passkey** on later visits to the same hostname. For remote sign-in, use an HTTPS domain configured with `KICK_WEB_ORIGIN`. Kick stores public credentials in the `kick_web_auth` Compose volume. Changing the password or API token revokes enrolled passkeys. Sign in with your password again to add a new one.

The generated configuration points to an OpenAI-compatible endpoint at `http://host.docker.internal:11434/v1`. Run your local provider separately, and make sure it accepts requests from Docker. The SQLite database lives in the `kick_state` Compose volume. The Virtual workspace and Chromium profile live in `kick_virtual`. Stop the services with `docker compose down` when you want to keep those volumes.

### Virtual browser sandbox

Virtual runs Chromium as the unprivileged `bun` user with its browser sandbox enabled. The Docker host must support unprivileged user namespaces. Compose loads [the Virtual seccomp profile](docker/chromium-seccomp.json) and drops all container capabilities. If the host blocks sandbox startup, browser actions fail. Keep the sandbox enabled when troubleshooting.

After upgrading, run `docker compose up -d --build` to install the pinned browser and apply the profile. A separately managed Virtual container also needs to be rebuilt and recreated with the same security options. After opening a page in Virtual, verify the renderer from a POSIX shell with `docker compose exec -T virtual bun - < docker/check-renderer.mjs`.

The profile is based on [Moby seccomp v0.3.0](https://github.com/moby/profiles/blob/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json) under the [Apache 2.0 license](docker/chromium-seccomp.LICENSE). Kick permits Chromium to create user, PID and network namespaces and to use `chroot` within its user namespace. Review these changes when refreshing the profile.

## Use the API

The base URL is `http://127.0.0.1:3000/api/kick`. For scripts, send `Authorization: Bearer <KICK_API_TOKEN>` on every request except health. Send JSON unless the route accepts a file. The API binds to loopback in the supplied Compose configuration.

The browser signs in with `POST /api/session` and `{ "password": "…" }`. The web service verifies it against the salted scrypt hash in `KICK_WEB_PASSWORD_HASH` or `KICK_WEB_PASSWORD_HASH_FILE`. Kick sends an HttpOnly session cookie that expires after 12 hours. `GET /api/session` returns the sign-in status. `DELETE /api/session` revokes the session and clears the browser cookie. Sessions live in the web service process, so restarting it or changing the password requires signing in again. For an HTTPS reverse proxy, set `KICK_WEB_ORIGIN` to the public origin and preserve its Host header.

| Route                                                       | Request or result                                                                                                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /personal`                                             | Opens Kick’s one persistent chat and returns its transcript, runs, and event cursor.                                                                                                                 |
| `POST /personal/messages`                                   | Sends a message to the same Kick chat as Telegram. Use the same message fields as the route below.                                                                                                   |
| `GET /projects` and `POST /projects`                        | List projects or create one with `{ "name": "Launch" }`.                                                                                                                                             |
| `GET /projects/:id/agents` and `POST /projects/:id/agents`  | List project agents or add an existing agent with `{ "agentId": "…" }`.                                                                                                                              |
| `PATCH /projects/:id`                                       | Set `orchestratorAgentId` to a project member’s ID or `null` to clear the assignment.                                                                                                                |
| `POST /projects/:id/messages` and `GET /projects/:id/chat`  | Send a request to the assigned orchestrator and read the results in its existing chat. The request returns its `chatId` for the event stream.                                                        |
| `GET /projects/:id/exchanges`                               | Read recent requests and replies between project agents.                                                                                                                                             |
| `GET /agents` and `POST /agents`                            | List agents or create a Team agent with `{ "name": "Research", "projectId": "…" }`. Each agent gets one chat.                                                                                        |
| `GET /agents/:id/chat` and `POST /agents/:id/chat/messages` | Read or send to an agent’s persistent chat. Its event stream is at `GET /agents/:id/chat/events`.                                                                                                    |
| `POST /conversations`                                       | Compatibility entry point that returns the existing Kick chat ID.                                                                                                                                    |
| `POST /conversations/:id/messages`                          | Send a client-generated UUID as `id`, a `text` string, and optionally `mode` or `skillId`. `steer` is the default. Use `followup` to queue a separate run.                                           |
| `GET /conversations/:id`                                    | Returns the transcript, runs, and current event cursor.                                                                                                                                              |
| `GET /conversations/:id/events?after=0`                     | Streams ordered events. Resume with `Last-Event-ID` or the `after` cursor.                                                                                                                           |
| `GET /conversations/:id/activity?after=0`                   | Returns a page of up to 200 activity events.                                                                                                                                                         |
| `POST /runs/:id/stop`                                       | Stops the agent run. An already launched Direct command can still finish.                                                                                                                            |
| `GET /search?q=report`                                      | Searches Kick’s chat. Add `agentId` to search a Team agent’s chat.                                                                                                                                   |
| `GET\|POST /memory`                                         | List or save a note. To save one in chat, start a message with `Remember that…`. Use `?agentId=…` on memory routes for a Team agent’s memory.                                                        |
| `PATCH\|DELETE /memory/:id`                                 | Edit `{ "text": "…" }` or remove a note.                                                                                                                                                             |
| `GET\|POST /skills`                                         | List or save a reusable skill with `name` and `markdown`.                                                                                                                                            |
| `PATCH\|DELETE /skills/:id`                                 | Update a skill or remove one that has no active or paused schedule.                                                                                                                                  |
| `POST /schedules`                                           | Send `title`, `prompt`, optional `skillId` and `agentId`, `cadence` (`once`, `daily`, `weekly`), `date` (`YYYY-MM-DD`), `time` (`HH:mm`), and an IANA `zone`. Results use the selected agent’s chat. |
| `GET /schedules` and `GET /schedules/:id/history`           | List schedules and inspect their occurrences.                                                                                                                                                        |
| `PATCH /schedules/:id`                                      | Set `status` to `paused`, `active`, or `canceled`.                                                                                                                                                   |
| `PUT\|GET /artifacts?path=inputs/source.txt`                | Upload raw bytes or download a file in the Virtual workspace.                                                                                                                                        |
| `POST /conversations/:id/direct`                            | From a signed-in browser, issue a host shell grant with `{ "seconds": 900 }`. Choose 1 to 3,600 seconds. Older browser clients can send `minutes` values of 10, 30, or 60.                           |
| `GET /conversations/:id/direct`                             | From a signed-in browser, inspect that session’s grant and commands still finishing.                                                                                                                 |
| `DELETE /direct/:grantId`                                   | From the browser session that issued the grant, revoke it for new host commands.                                                                                                                     |
| `GET /direct/commands/:id`                                  | From the browser session that issued the grant, inspect a host command’s status, output, and exit code.                                                                                              |

Scheduled runs execute in Virtual and can finish while the browser is closed, provided the worker and host stay online. Kick marks offline occurrences as missed and resumes the normal schedule. An interrupted tool action with an unknown outcome is recorded for review.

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

## Verify the core

With Bun 1.4.5, run `bun install --frozen-lockfile`, `bun run build`, `bun run test`, and `cargo test --manifest-path bridge/Cargo.toml`. Bun manages dependencies, scripts, the worker, and test suites. The API tests use real SQLite and loopback HTTP. They exercise separate messages, live steering, event replay, scheduled run admission, and Direct expiry. To run the native host integration test, build the bridge and set `KICK_TEST_BRIDGE_BIN` to its executable path before running the core tests.

Before tagging a release, run the same shell check on Windows, macOS, and Linux. On a working Docker installation, run a clean Compose build, upload a sample file, ask a tool-capable model to make a report in Virtual, then download the artifact. Repeat with the hosted and local providers you intend to support.
