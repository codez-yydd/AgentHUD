# AgentHUD · Usage and quotas for AI coding agents

**English** · [简体中文](README.zh-CN.md) · [Download from GitHub](https://github.com/codezwx/AgentHUD/releases/latest) · [Download from Gitee](https://gitee.com/codezwx/AgentHUD/releases) · [MIT](LICENSE)

**How much Codex quota is left? When does Claude reset?** AgentHUD puts plan limits, token counts and estimated costs for your coding agents on your desktop. Check the island before starting another task, then open the dashboard to investigate a spike down to individual sessions and requests.

<p align="center">
  <img src="doc/img/island-collapsed.png" width="560" alt="Compact island showing five-hour and weekly allowances for Codex, Claude, Kimi and ZCode"/>
</p>

## Quick start

[Illustrated setup guide · From download to your first request](doc/first-run.md)

1. Download a Windows x64 or macOS installer from [GitHub](https://github.com/codezwx/AgentHUD/releases) or [Gitee](https://gitee.com/codezwx/AgentHUD/releases). On macOS, choose Apple Silicon or Intel. On Linux, [build from source](#build-from-source).
2. Run a request in your usual coding agent. Click the tray icon (menu bar on macOS) or press <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> to open the panel. On macOS use <kbd>Option</kbd> for <kbd>Alt</kbd>.
3. Right-click the tray icon to enable the island or open the main window. AgentHUD reads local usage records. For subscription limits, sign in to the provider or add an account under **Credentials**.

> Screenshots use sample data from the current source tree. Session titles, context tracking improvements, per-model cache rates and output shares, and a local preview while the island loads synced usage landed after [v2.1.6](.github/release-notes/v2.1.6.md). Release builds may look different.

## Island and tray

In this example, Codex has **8% left in the five-hour window, with 18 minutes until reset**, and 61% of its weekly allowance left. Hover over the island to see that Claude still has 74% of its five-hour allowance.

| Compare remaining quotas and reset times | Break down the last seven days by source |
| --- | --- |
| ![Expanded island with four plans](doc/img/island-home.png) | ![Seven-day usage chart on the island](doc/img/island-usage.png) |

Dock the island on any screen edge. Its [request log](doc/img/island-logs.png) lets you filter by time, source and device to check cache hits, time to first token, output speed and request status.

[Side dock](doc/img/island-side-combo.png) · [Screenshots and recording](doc/img/island-shot.png) · [Island guide in Chinese](doc/island-hud.md)

The tray panel covers today, the last 24 hours, 7 days, 30 days or a custom range. Compare each agent’s share of estimated cost, then select an agent to see its last model, request count, cache hit rate and token breakdown.

<p align="center">
  <img src="doc/img/en/summary.png" width="330" alt="Tray summary with tokens and estimated cost by agent"/>
  <img src="doc/img/en/tray-codex.png" width="330" alt="Codex Plus quotas, model, usage trend and token breakdown"/>
</p>

## Dashboard

### How long will my plan last?

**Quota cockpit** puts the tightest limits first and lists upcoming resets in time order. Hide a source in Settings to exclude it from this page’s cards, totals, trends, reset timeline and refresh requests. This leaves local collection and sync unchanged. After switching Z.ai accounts the cockpit rereads local history. Choose **Refresh** for a new reading.

The cockpit refreshes Claude Code and Kimi Code limits without importing session logs. Codex refreshes skip usage trends and cost calculations. Codex still reads local sessions to fill gaps in today’s quota history and generate forecasts. During a temporary outage, historical readings remain visible and forecasts pause until live limits are confirmed again.

For Cursor, the cockpit requests only the personal plan limits and billing cycle. It skips profile and usage event requests. Cached readings keep their original sample time. Returning to the window after switching accounts or signing out hides the previous login’s readings.

Cursor and Grok weekly quotas count separately in the cockpit average by default. When both weeks use one shared allowance, select that Grok account in the Cursor weekly quota control to replace Cursor’s weekly reading with Grok and count the shared week once. The choice stays in page memory only and clears when the Cursor login changes, the selected Grok week expires or disappears, Cursor leaves the weekly window, or the page closes. Same-login refreshes and Grok renames keep it. Expired Grok windows remain in local history and trends without counting toward current readings.

The Cursor tray panel shows the personal spending cap and shared team pool in a separate compact section. The team pool belongs to the team and is never added to your personal cap. Disabled values, zero limits, and all-zero placeholders without positive evidence are hidden. A true zero used or remaining amount stays visible when paired with a positive cap or another positive reading. These amounts stay on this panel and do not enter quota history, the HUD, on-demand balance or sync.

For a signed-in Codex subscription, compare how many tokens the same remaining allowance might cover in Standard or Fast mode. These are alternative scenarios. Expand each estimate to see the range and sample count. The panel flags stale or insufficient observations.

In **Codex quota changes and local usage**, select a drop from the past 72 hours to see matching local sessions, requests and tokens. Click a session to open its task timeline. The comparison uses consecutive readings up to 30 minutes apart for the same account, plan and reset cycle. Fixed 30-day readings start accumulating after the upgrade and are available for review only. Windows can overlap, so avoid adding their totals. Other devices, concurrent tasks and reporting delays make it impossible to assign the drop to an individual task.

Expand **7-day backtest** to compare estimated and observed quota drops for the selected model. Each replay uses current price settings and samples settled before the interval, then applies the estimated rate to the actual token count. Each window and mode checks up to 24 recent eligible intervals with drops of at least 2 percentage points. Mean absolute error appears after 3 checks. Reference multipliers and log-based estimates are excluded.

![Codex forecast, remaining quotas and upcoming resets](doc/img/en/dashboard-quota.png)

### Which model used the most tokens? Which requests slowed down?

Filter **Overview** by date and agent. Switch between tokens, requests and estimated cost, then compare cache rates and output shares in the model table. Open **Request logs** to check the model, Codex mode, timings, retries and errors. The `≈` symbol marks approximations. See [how speed and usage are measured](doc/token-speed-accounting.md) (Chinese).

Overview keeps usage totals across all sources, including those hidden in Settings. The quota column shows enabled sources only. A valid quota can appear before the first local session. When you hide a source or the quota table, Overview skips quota lookups for Codex, Claude Code, Kimi Code, OpenCode Go and MiniMax while keeping their local usage totals. Changing a saved OpenCode Go or MiniMax credential refreshes that source without reloading usage history.

Usage reports read Codex, Claude Code and Kimi Code session logs without requesting plan limits. Device sync continues to follow your settings. The report defaults to the last 90 days and offers today, 7/30/90-day presets and a custom local-date range within the last 365 days; all KPIs, activity heatmap, trend, model usage table, Markdown export and share card use the selected range. The model usage table reuses the Overview model aggregation without an extra fetch, and keeps its collapse/expand layout preference separate from the Overview table.

Cursor usage still requires online events. Reports and the Overview with Cursor quota hidden skip the extra profile and plan requests. Reports show daily model usage and list costs for the current local login. Selecting another device excludes these events. Opening a report clears older report caches, and new report caches omit Cursor data.

If Cursor returns incomplete usage records, Overview, the floating panel summary and reports flag the partial totals. Markdown exports and share cards include the same warning. Background daily totals, period comparisons and daily quota estimates skip incomplete records. Refresh to retry.

The main-window usage report also shows a compact **Cache hit rate comparison** for enabled local sources: the selected range versus the immediately preceding range of the same number of local calendar days (crossing years and daylight-saving changes). Both date ranges are shown, with a note when the current range includes today and is still in progress. Rates add cache reads and the source's input total before dividing: input totals include cache reads for ZCode, Codex, DSH, OpenCode and MiniMax Code, and include regular input plus cache reads and writes for Claude and Kimi. Each row reports rates, change in percentage points, exact valid-request samples, cache reads and input totals. The comparison uses one read-only local summary after the report's local refresh, queries only visible or selected sources, and does not change exports, share cards or the narrow window.

Limitations: this comparison covers local sources only. Other remote devices are unavailable, and Cursor is marked unavailable because its remote event summaries lack complete, reliable cache-write data. Zero input totals, missing cache fields in older data, invalid values, insufficient history, no prior samples and read failures are shown as not comparable instead of a decline. History coverage uses each local source's earliest stored record and cannot detect internal gaps; no cause is inferred.

The same local summary also shows a compact **Failures and retries** analysis for the current range, next to the cache comparison. Per source it lists total requests, failed, cancelled, requests with retries, recorded retries, the deduplicated union of failed/cancelled/retried requests, and known estimated cost for that union. Failure, cancellation and retries are independent and may overlap on one request; a request that both failed and retried is counted once. Cost uses the shared per-request pricing rules and current exchange rate, once per row, without multiplying by retry count; it cannot isolate how much retries cost extra. It uses the same date range, agent visibility filter, read-only local summary and currency. Remote devices are unavailable, and Cursor is marked unavailable because it lacks reliable status/retry records. It does not enter Markdown exports, share cards or the narrow window.

Limitations: like the cache comparison, this covers local sources and the current range only. Some sources (for example DSH) do not provide status or retry columns; the card shows only the source, total requests and a concise "records not provided" note instead of seven dashes or zeros. If one column is missing, or a row has an unknown status or NULL, negative or malformed retry value, confirmed failed, cancelled or retried requests are still counted (marked with `*` for incomplete statistics); known cost is kept for confirmed related rows. If no related request is confirmed while unknown records remain, related count and cost show — instead of a false zero. Missing prices or incomplete/invalid token records are never treated as free; partial pricing shows "Priced x/y requests" and sums only known rows, while a true zero price shows $0.00/¥0.00. Pricing-query failure is reported separately from a missing price; tiny positive costs show "<0.0001" instead of zero. A read failure for one source affects only that source's block and leaves the other block's result intact.

The main-window report toolbar also offers a low-interruption, manual **Sanitized weekly report** entry. Only after the user opens it does it fetch the fixed last 7 local days (includes today, marked as still in progress) and the immediately preceding 7 days from local sources, independent of the report range and device filter above. The report states both ranges, the currently visible agents, the local-only scope and why Cursor is excluded. It reuses the existing cache-hit comparison and failure/retry aggregate IPC without a new background job or reading request details: verifiable sample counts, both-period cache comparison, deduplicated failure/retry counts, related-request estimated cost, and pricing coverage/missing boundaries are retained. Failures and retries cover the current period only; the previous 7 days have cache comparison only. Repeated-read comparison is currently available only per session in **Sessions → Task timeline**, with no reliable week-range aggregate, so the weekly report explicitly says it is not included, does not scan session logs, and points to the task timeline for a single session.

The weekly Markdown is generated only from whitelisted fixed source names, numbers, dates and translated fixed copy. It never includes accounts, devices, paths, projects, models, sessions or raw error text. Nothing opens, copies or saves automatically; preview, copied text and saved Markdown are exactly the same string. Saved filenames combine the fixed date range with the saving millisecond (so same-day filter or currency changes cannot overwrite an earlier file); a failed save shows only fixed copy, never a path or error detail. The report keeps both date ranges explicit and includes a privacy note; the preview is a portal overlay that closes with Escape, and narrow/short windows can scroll its content and operate the Copy/Save buttons. This is desktop main-window only and leaves existing report export, share cards and the narrow window unchanged.

| 30-day trends and activity heatmap | Cache hits, latency, speed and status by request |
| --- | --- |
| ![Usage overview](doc/img/en/dashboard-overview.png) | ![Request logs](doc/img/en/dashboard-logs.png) |

### How much context is left?

**Live sessions** groups recent activity by session and project. A session counts as active if it had a request in the last three minutes. The token total adds up every request, including repeated cache reads. **Context usage** plots the input to each request and estimates remaining space when the model’s context limit is known. A long session can use many times the context limit in total.

Open **Sessions → Task timeline** to see local Codex and Claude Code sessions alongside their subagents. Sessions are grouped only when the logs establish a link. Each task spans its first and last recorded requests, including pauses and counting overlapping time once. Select a row to inspect the session’s latest 100 requests by model, input, output and status, or jump to its context chart. Each request row also shows its estimated cost in the selected currency, cache-read tokens and recorded retry count. Cache reads are not added again to input, and retries are informational rather than extra billable requests.

Expand **Cost breakdown** to compare estimated main-session and subagent costs and review requests, tokens and costs by model. It also lists up to three highest known request estimates across the full task, including subagents, with the owning session, time, model and amount; selecting one switches to that session. Where a valid split is available, each listed request can be expanded separately to review uncached input, cache read, cache write and output estimates. Older or invalid split data keeps the ranked list without an expand control. The breakdown covers all requests in the selected period. If model prices or candidate data are missing, only known costs are compared and the limitation is noted. The subagent percentage is omitted when prices are missing. A retry summary shows the request count, retry count and full request estimates for requests with recorded retries, broken down by task total, main session and subagents. Each request's full estimated cost is already included in the task total; logs cannot separately determine any extra cost caused by retries. Estimates do not measure subscription quota consumption or actual charges.

Choose **Tool calls** to see up to 100 recent calls in the selected session. Bars show the interval between logged calls and results. Missing endpoints have no estimated duration. A returned result alone does not confirm success. The view reads up to the last 8 MiB of the local log plus Codex session metadata. It displays built-in tool names, groups custom tools under MCP or Other, and omits arguments and result text.

Tool calls in local **Claude Code** sessions also show a compact **Read returned-content comparison**. It compares consecutive successful built-in Read calls only when they share the same absolute path and exactly the same known read range (offset/limit/pages), ordered by successful completion time. Only reliable plain-text results count. Failed, unpaired, duplicate or ambiguous-ID, overlapping, truncated, binary, placeholder or otherwise incomplete results are excluded and marked as partial. The same last-8-MiB, single-line and time-window limits apply. Paths, tool/session IDs, arguments, result text and hashes are never sent to the UI, logged or persisted: comparison happens in memory and target files are never opened. The card reports comparable samples, same returned content and returned content changed. Same returned content does not prove the source was unchanged, and no wasted cost is inferred. This comparison is available only for local Claude Code; other sources do not show it.

In **Island → Messages → +**, add Codex or Claude to enable local reminders. Both are off by default. The island reports the end of a reply, a request error or a prompt for input when the main session logs a matching event. Codex can also report interruptions. Notifications show only the source and status. Click a message or desktop popup to select its session in the task timeline. If the log has not been indexed, the match is ambiguous or the reminder has expired, you can refresh or browse all tasks. A reply can end while other work continues.

| Live sessions and request counts | Input tokens and cache reads for one session |
| --- | --- |
| ![Live session totals](doc/img/en/dashboard-sessions.png) | ![Context usage over time](doc/img/en/dashboard-context.png) |

## Supported services

| Source | Available data |
| --- | --- |
| Codex, Claude Code | Local sessions and model usage, five-hour and weekly subscription limits. Codex also shows explicitly reported fixed 30-day limits. Claude can also report model-specific limits and extra usage |
| ZCode / Z.ai, Kimi Code | Local usage, speed, plan limits and resets. GLM Coding Plan includes monthly MCP usage, and Kimi supports booster balances |
| Cursor | Plan usage, model breakdown and cost. An active unified weekly pool shared with Grok replaces legacy Auto, API or plan-total readings |
| OpenCode, MiniMax Code, DeepSeek Harness | Local requests and tokens, plus OpenCode Go or MiniMax plan usage and DeepSeek platform balances |
| GitHub Copilot CLI (experimental) | Local model and token totals, per-call logs, sessions and manual Copilot account quota checks |
| Gemini CLI | Local session usage (experimental) and separate Pro, Flash and Flash Lite quotas when available via OAuth |
| Kilo Code and Synthetic (experimental) | Personal Kilo balance and current Kilo Pass usage, Synthetic subscription and search quotas. Requires a manual API key |
| Grok, Qoder, LongCat, MiMo, Alibaba Cloud Bailian, Tongyi Lingma, StepFun and others | Provider-specific limits, credits or balances via local sign-in or manual credentials |

Available fields depend on the provider. With an API proxy, local usage can still be available even when subscription limits are unavailable. For providers that accept manual credentials, use **+ Add service** to check a plan without installing its CLI.

## More features

- **Projects and reports.** Browse sessions by project, compare weekly quota cycles and export Markdown daily or weekly reports. Model speed compares output rates and time to first token.
- **Agent Assets.** Discover, preview and export subagents, skills and global or project instructions such as `AGENTS.md` and `CLAUDE.md`. Supported tools include ZCode, Codex, Claude Code, Kimi Code, OpenCode, DeepSeek Harness and MiniMax Code. Installation support varies. Native agent definitions for the last two require manual registration.
- **Multiple devices.** Connect a [self-hosted sync server](server/README.en.md) to combine usage on the dashboard and island, or check the [iOS app and widgets](ios/README.md). Update the server alongside the desktop client for Codex request modes and remote asset deletion.
- **Desktop tools.** The island includes clipboard history, media controls, notifications, scrolling screenshots and recording. Windows and macOS support local OCR and translation through your configured provider. A session overlay, desktop pet and ZCode live wallpaper are also available. Support varies by platform.

## Configuration and data

Open **Settings** in the main window for data sources, currency, exchange rates, display options and shortcuts. **Credentials** manages accounts, labels and supported regions. AgentHUD stores its settings in `~/.agenthud/` and attempts to migrate older `~/.zbar/` installations on first launch. Shortcut preferences live in `~/.agenthud/shortcut.json`.

<details>
<summary>Usage sources, subscriptions and credentials</summary>

- **ZCode** usage comes from a read-only connection to `~/.zcode/cli/db/db.sqlite`. Set `ZBAR_DB` to override the path. For Coding Plan, AgentHUD checks account credentials in `credentials.json` before falling back to the provider in `config.json`. Z.ai also accepts a manual API key.
- **Codex, Claude Code and Kimi Code** use local session records. Default locations include `~/.codex/sessions`, `~/.claude/projects` and `~/.kimi-code/sessions` respectively. Kimi also supports OAuth or an API key. Cursor requires a local sign-in or a supported cookie.
- **GitHub Copilot CLI** reads `~/.copilot/session-state/*/events.jsonl` or the equivalent directory under `COPILOT_HOME`. Filter by Copilot in Overview or Request logs. Enable the source in Settings if its tray tab is hidden. AgentHUD deduplicates per-call records and attributes legacy increments to the shutdown date. Missing request counts are left out. Only accounting fields, model and session identifiers and project paths are indexed locally. No browser login or usage upload is involved. Cost estimates use local prices and do not indicate GitHub billing or plan balance. Editor chat and OpenTelemetry exports are excluded.
- **Copilot quota** works without session logs. Sign in with `copilot login`, then choose **Check quota** on the Copilot tab or its card in **Quota cockpit**. AgentHUD uses the [Copilot SDK quota interface](https://github.com/github/copilot-sdk/blob/main/docs/features/usage-and-billing.md) through the installed CLI. Use a compatible `copilot` on your PATH or set `COPILOT_CLI_PATH` to the absolute executable path. The CLI contacts GitHub on demand. AgentHUD displays the premium requests, chat and completions data returned for that account. It distinguishes unlimited access from missing limits and reports overage separately. It does not infer organization budgets or charges. When the CLI supplies matching account details, AgentHUD shows the plan category and flags usage-based billing. A request limit does not indicate the AI credit balance. The page refresh button skips Copilot. Readings stay in the current view and are excluded from totals, history and sync.
  - **AI credits this cycle** appears only when the CLI provides a valid usage count for the verified account. This optional count may lag. AgentHUD uses the premium interaction counter once, without adding duplicate chat or completion counters or estimating a credit limit or balance from request counts.
  - Plan labels use account identifiers returned for the verified CLI login and the [VS Code Copilot entitlement mapping](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/services/chat/common/chatEntitlementService.ts#L965-L1032). Ambiguous individual SKUs fall back to **Individual**, and unrecognized plans are omitted. AgentHUD does not infer a plan from request limits, AI credits, billing mode or quota usage.
  - Choose **View usage on GitHub.com** to open Copilot settings in your browser. Check that your browser and CLI use the same account. See [GitHub’s AI credit usage guide](https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage) for individual plans and organization seats.
  - When the window becomes visible or regains focus, AgentHUD checks the account and host against the [local Copilot CLI configuration](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference). This check runs locally without starting the CLI, accessing the keychain or contacting GitHub.
  - If you switch accounts, sign out or the local configuration cannot confirm the same account, the card hides the earlier reading. Choose **Check quota** to get a fresh reading.
- **Gemini CLI** reads JSON and JSONL sessions in `~/.gemini/tmp/*/chats/` and its immediate subagent directories. Select Gemini CLI in Overview or Request logs. Each model reply with a timestamp and token counts contributes one request. Input includes cache reads and output includes thinking tokens. The project path comes from `.project_root`. The local index excludes chat text and tool results. Usage records stay on the device. Prices are local estimates. Account quotas are queried separately with Google OAuth through Gemini CLI. For custom profiles, `ZBAR_GEMINI_HOME` points to the configuration directory itself and takes precedence over `GEMINI_CLI_HOME/.gemini`.
- **Codex subscriptions** show five-hour, weekly and fixed 30-day limits even without local sessions. Refresh after switching accounts. With a known account ID and plan, local trends resume when you switch back or renew credentials. A detected plan change starts a new period. If the account ID or plan is missing, only the current uninterrupted login counts. Same-day log readings must match the account, plan and quota pool. Local comparisons and daily changes exclude remote and unmarked readings. Existing quota sync continues. Random history markers stay on this device. Session token counts remain grouped by source.
- **Codex quota readings** show the original sample time in the detail and summary views. If a live lookup temporarily fails, AgentHUD labels unexpired readings from matching local logs. This fallback creates no live sample. Forecasts require a verified login and plan. Use **Refresh** to recheck after connectivity returns.
- **Custom Claude Code profiles** use `ZBAR_CLAUDE_HOME` first, then `CLAUDE_CONFIG_DIR`, as passed to the AgentHUD process. Specify a single configuration root without the `projects` suffix.
- **Claude subscriptions** can show separate Opus and Sonnet weekly limits even before the first local session is logged. For accounts with only a monthly budget, the quota card shows reported USD spending and the cap. A missing spend value leaves just the cap.
- **Kimi Code subscriptions** can show five-hour, weekly and monthly limits independently, even without session logs. The CLI login takes priority. If its quota request fails, the main card stays with that login. Without a CLI login, a single saved account supplies the main card. If you saved several accounts, view them individually under **Other accounts**. Returning to Overview, Compare or the quota dashboard checks the local login and region. Switching accounts or regions or signing out hides the previous limits and preserves session totals. History checks do not unlock the keychain or renew tokens. Quota and translation requests use CLI OAuth access tokens only when more than 60 seconds remain. Run `kimi` to renew the login, then refresh AgentHUD. For both credentials and sessions, AgentHUD looks for the configuration root in `ZBAR_KIMI_HOME`, then `KIMI_CODE_HOME`, then `~/.kimi-code`.
- **Kimi web sign-in** is available from **Credentials → Add credential** in the main window and from the floating panel. Select Kimi and your account region, choose **Web sign-in**, then open the authorization page. To cancel while waiting, return to manual input or close the dialog. AgentHUD automatically slows down when Kimi rate-limits authorization checks.
  - Web sign-in uses separate credentials. Quota checks and translations reuse the access token if it has more than 60 seconds left. AgentHUD keeps this token in memory only. Concurrent requests for the same account share a single renewal.
  - AgentHUD encrypts new refresh tokens on your device and keeps your quota history. If saving fails, the new token stays in memory only. Check your system keychain or file permissions and refresh quota again before quitting AgentHUD.
- **Gemini CLI subscriptions** work without session logs. The quota dashboard tracks Pro, Flash and Flash Lite separately, with reset times when available. Overview and Compare highlight an exhausted model first, then prefer Pro, Flash and Flash Lite in that order. AgentHUD keeps renewed tokens in memory and leaves the CLI login file untouched. Model quota history stays on this device and excludes emails and project IDs.
- **Gemini quota project** can be set in the environment that starts AgentHUD or in the active Gemini profile’s `.env` file. AgentHUD checks `GOOGLE_CLOUD_PROJECT` first, then `GOOGLE_CLOUD_PROJECT_ID`. The launch environment wins for each variable. Use a literal project ID. AgentHUD skips workspace `.env` files and does not expand variables. Returning to the quota dashboard, Overview or Compare checks the local login and project and hides previous readings after a switch or sign-out. When the floating panel updates Gemini, Overview and Compare reread only the local Gemini quota and keep the loaded session totals. Selecting a single remote device in Compare excludes local quotas. Changes made only on the server appear after the next successful quota refresh.
- **Cursor subscriptions** can show plan limits without event details, including an API-only reading. After a successful usage summary for a verified login, AgentHUD makes optional best-effort requests to Cursor’s weekly status endpoint and, for unified personal memberships, its monthly usage-status endpoint with the same cookie. An active unified pool appears as one weekly remaining reading shared with Grok, with its own reset and without legacy Auto, API, plan-total or monthly cycle readings. Accounts outside a unified personal membership make no monthly request. A valid monthly reading shows current on-demand spending and its own reset, and falls back to the original summary on-demand values if the request fails, is invalid or unavailable, or expires. If the weekly request fails or returns no active pool, the legacy plan display remains. No separate Grok sign-in is added. Manual accounts show reset times when a billing cycle end is available. Refresh after switching logins to discard cached date ranges.
- **Claude, Kimi, Gemini CLI and Cursor quota history** uses readings from the current uninterrupted local login. Refresh after switching accounts. A new history period starts when AgentHUD restarts, the plan changes, CLI credentials rotate, or you switch Kimi regions or Gemini quota projects. Older records follow the existing retention policy. Five-hour readings, regular weekly readings and legacy Cursor billing-cycle readings still sync. Cursor’s unified weekly pool stays on this device, is excluded from sync and does not duplicate Auto or API history. Local trends and daily changes exclude remote and unmarked readings. Random login markers, Claude model limits and budgets, and Kimi monthly totals stay on this device. Session tokens remain grouped by source.
- **OpenCode Go and MiniMax Code** show the available quota windows independently. The overview and tray summary prefer official OpenCode Go readings. Local estimates cover Go sessions across accounts on this device. MiniMax Code can query a valid local login even before any session is recorded. MiniMax shows the current interval and weekly limits from one model. A failed account refresh leaves other accounts visible.
- **Alibaba Cloud Token Plan** prioritizes a valid team credit pool. Personal plans can report any combination of five-hour, seven-day and billing-month quotas. Percentages remain available without tier limits. Personal windows sync with protocol 14. After an upgrade, the desktop app uploads retained readings.
- **Xiaomi MiMo** supports a dedicated Token Plan API key for mainland China or Singapore. With a console cookie, wallet balance and credit usage are independent. If one fails, the other remains visible unless the login is rejected. For multiple items, only the reported monthly aggregate is used. Both integrations have offline sample coverage.
- **LongCat** checks the active token pack before falling back to legacy usage. Fuel balances and the earliest expiry stay visible when the main quota is temporarily unavailable. Expiry dates are excluded from the reset timeline.
- **StepFun** displays five-hour and weekly limits or separate subscription and top-up credits. When individual percentages are absent, complete credit balances and capacities across all buckets yield a combined reading. Syncing rolling limits and combined credits requires protocol 15. Both integrations have offline test coverage.
- **Qoder** combines member and shared credit counters after computing usage for each pool. When member usage and capacity are both zero, the desktop app makes one additional request to the same site with the same login. Team credits are labeled separately and stay on this device. If that request fails, the member reading stays visible and team availability remains unknown. Requests stay in the selected region.
- **Alibaba Cloud Coding Plan** shows the selected subscription’s five-hour, weekly and billing-month usage. With multiple subscriptions, missing readings stay unknown and expired plans are excluded. Both changes have been tested with synthetic data.
- **Grok** accepts a CLI sign-in or manual token. The app reads credit usage percentages and older monthly bills. Complete periods can identify weekly and monthly windows. Other periods use the Credits label. A reset time alone leaves usage unknown. The tray panel hides a Grok quota once its reset time is reached. When all quotas for an entry expire, it shows a refresh hint. Credits without a reset time stay visible. The new response formats have been tested with synthetic data.
- **Local sign-in history** for Grok, OpenCode Go, MiniMax Code and DeepSeek Harness hides the previous account’s dashboard trend on refresh. Credential rotation and app restarts also start a new trend. Only the live Grok CLI card shows the email address. New snapshots use a generic label. Sync groups by device and display label, so successive CLI accounts on one device can share a group.
- **Saved credential history** in the local quota dashboard keeps separate readings for credentials with the same label. Renaming preserves the trend. Changing the key or region starts a new trend, and removing the credential hides its readings. After restart, readings appear once the app verifies the credential. Older samples without a local identifier stay on disk until normal cleanup. The identifier is excluded from sync.
- **Multi-account sync** adds numbers to duplicate display labels for supported providers, such as “Work” and “Work (2)”. Saved remarks stay unchanged. iOS shows the latest reading per device and display label from the past 24 hours. Previously merged samples cannot be separated. After a rename or deletion, the old label may remain on the phone for up to 24 hours after its last sample.
- **Kilo Code and Synthetic** use personal API keys entered under **+ Add service**. These integrations only query quotas and keep their history on this device. Kilo excludes organization balances. Synthetic partial refills are omitted from full reset times. Both integrations have offline sample coverage and still need live plan verification.
- **Other providers** accept API keys, cookies or tokens as indicated in the app. Gemini and Grok can use local CLI sign-ins. Quota and balance queries contact the relevant provider.
- **Manual credentials on main** are encrypted per service under `~/.agenthud/credentials/`. Keys live in macOS Keychain, Windows Credential Manager or Linux Secret Service. Linux builds require D-Bus development files and the app needs a running Secret Service. Legacy plaintext files migrate individually on first successful access. If the store is unavailable, the original file stays in place. Unlock the store and reload. New credentials never fall back to plaintext.
- **Recovery** requires the original system key. Before upgrading, make sure you can sign back in or replace your API keys. Older clients cannot read encrypted files. Avoid resetting them in an older client. Copying files alone cannot restore access on a new device. If a system key is permanently lost, move that service’s file to a safe location before adding credentials again.
- **Scope** is limited to AgentHUD’s provider credential directory. Third-party login files, legacy Cursor settings, ZCode account snapshots (`~/.agenthud/accounts/`) and existing backups are unchanged. Usage sync excludes credentials and account snapshots. Keep them out of public issue reports.

</details>

<details>
<summary>How cost estimates work</summary>

The **Pricing** page uses USD per million tokens and can check for reference price updates. Here is a sample `~/.agenthud/pricing.json` entry.

```json
{
  "usd": {
    "example-model": { "input": 1, "output": 3, "cache_read": 0.1, "cache_write": 1.25 }
  }
}
```

For sources like Codex that include cached tokens in input, AgentHUD subtracts cached tokens before pricing ordinary input. Claude and Kimi report cache reads and writes separately. Each of the four counts is multiplied by its rate and the sum is divided by one million. Cache writes default to the input rate. Missing model prices may understate the total. **Use estimates to compare workloads and check your provider’s bill for actual charges.**

</details>

<details>
<summary>What gets synced?</summary>

Sync is off by default. Start the matching [server](server/README.en.md) from the repository root.

```sh
cd server
python3 app.py
```

The server checks and installs missing dependencies on startup. To upgrade, keep your data directory, replace the server files and restart as usual. HTTP and WebSocket share the existing port.

Enter its URL, master token and a device name under **Sync & devices**. Register the device and sync manually or on a schedule. Device settings live in `~/.agenthud/sync.json`.

Synced data can include model and token counts, timestamps, device, project and session identifiers, request modes, timings, status, quota snapshots and prices. **Asset uploads are a separate action** and transfer the selected file contents. Deleting a remote asset removes its entire version history while keeping installed local copies.

</details>

<details>
<summary>ZCode desktop extensions</summary>

Open **Skin center → ZCode** for the independent session overlay, desktop pet, stats bar and [live wallpaper](doc/img/zcode-skin.webp). Injection backs up the original resources. Reinstall after upgrading ZCode. On macOS, injection can disable ZCode’s built-in updater even after restoration. You may need to download ZCode again from its official site.

</details>

## Read-only cost CLI (open-core preview)

The independent [`crates/agenthud-core`](crates/agenthud-core/) crate contains the shared pricing calculation and the read-only `agenthud-cli` command. It takes one usage JSON object or a JSONL batch from stdin or a file, uses prices you supply as **USD per 1,000,000 tokens** (inline or in an explicitly supplied read-only price table), and prints estimated JSON cost. It does not use Tauri, credentials, the network, account files, settings or the desktop database. Prices are supplied by hand: nothing is fetched, guessed or saved; the CLI writes no files. This is an estimate, not a provider invoice.

On the first checkout, fetch the independent CLI's locked dependencies once (this command needs registry access; skip it if they are already cached):

```sh
cargo fetch --locked --manifest-path crates/agenthud-core/Cargo.toml
```

Then run these read-only examples and checks from the repository root; the sample is synthetic:

```sh
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --file crates/agenthud-core/fixtures/sample.json --fx 7.2
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --jsonl --file crates/agenthud-core/fixtures/batch.jsonl --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost < crates/agenthud-core/fixtures/sample.json
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --jsonl --pricing crates/agenthud-core/fixtures/pricing.json < crates/agenthud-core/fixtures/batch.jsonl
cargo build --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
```

The [single sample](crates/agenthud-core/fixtures/sample.json) and [its expected output](crates/agenthud-core/fixtures/sample.expected.json) are shared by the CLI integration test and a desktop pricing test. The synthetic [pricing table](crates/agenthud-core/fixtures/pricing.json), [batch input](crates/agenthud-core/fixtures/batch.jsonl) and [batch expected output](crates/agenthud-core/fixtures/batch.expected.json) exercise provider-prefix lookup, inline-price priority, an unknown model, and a real zero price. `--fx RATE` is optional (USD→CNY): USD fields always stay USD, and `--fx` adds `fx_rate` plus a `cny` object containing the converted values.

Input and units:

- A record is one JSON **object**: `source`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `total_tokens`, optional `model_id`, and a `price` object when pricing inline. Token counts are non-negative integers in provider token units. Prices are USD per 1,000,000 tokens.
- `source` is one of `zcode`, `codex`, `claude`, `kimi`, `dsh`, `opencode`, `minimaxcode`, `copilot`, `gemini`. Claude/Kimi use **separate** input: `input_tokens` is non-cache input, and cache-write tokens are `max(cache_write_tokens, total_tokens - input_tokens - output_tokens - cache_read_tokens, 0)`. Other sources use **included** input: `input_tokens` includes cache read/write, so non-cache input is `max(input_tokens - cache_read_tokens - cache_write_tokens, 0)`.
- `price.input`, `price.output` and `price.cache_read` are required. Omitting `price.cache_write` (or setting it to `null`) uses `price.input`; explicitly zero prices are valid. Both the top level and `price` must be JSON objects when `price` is present.
- `--pricing PATH` reads a read-only object shaped `{"usd": {"<model_id>": {"input": 3.0, "output": 15.0, "cache_read": 0.3, "cache_write": 3.75}}}`. The CLI looks up a record by `model_id` using the same desktop rules as single cost (original id, then provider-prefix fallback; exact then case-insensitive plus `.`/`-` normalization). **An inline `price` always wins.** A legacy or default table's `version`, `note`, `hidden` and old `cny` metadata is accepted but ignored and is never treated as prices; other unknown top-level fields are rejected. Duplicate `usd` model keys, including JSON-escaped equivalents, are rejected.
- Without `--pricing`, every record needs an inline `price`. With `--pricing`, a record may omit `price` and use `model_id`; a missing/empty `model_id` then is an error, while an **unknown model** is retained as an unpriced record in batch mode. Single cost with an unresolved model exits non-zero instead of reporting zero.
- `--jsonl` treats input as JSON Lines: one usage object per line. Blank (empty or whitespace-only) lines are skipped but still count toward physical 1-based line numbers. An empty file, empty stdin, or a blank-only input is a valid **zero-record** batch and prints a summary with zero counts and null totals (exit 0).
- Single `cost` output stays compatible: JSON with `currency: "USD"`, `total`, and `parts` containing `non_cache_input`, `cache_read`, `cache_write`, and `output`. For `--jsonl`, one summary object is printed after all lines: `records`, `total_tokens` (sum of each record's `total_tokens`), `priced_records`, `unpriced_records`, known-cost `total` and `parts`, and `sources`—an array of groups sorted by source name with the same fields plus `source`. Only priced records contribute cost. If a scope has no priced records, its `total` and `parts` are `null`, never zero (and `cny.total`/`cny.parts` are `null` with `--fx`); a real zero-price record is priced and produces numeric `0`. All values are unrounded estimates from the shared desktop calculation function.
- Malformed JSON, unknown/misspelled/duplicate fields, positional arrays, unknown sources, negative or non-finite values, unsupported token counts, priced-cost overflow, total_tokens overflow and pricing-table problems exit non-zero. Batch errors include the physical input line number, and **nothing is written to stdout** when any line fails (no partial summary). Error messages do not echo input JSON or values. Run `agenthud-cli cost --help` for complete field help; after `--`, a name such as `--help` is treated as a file name.

### Read-only local usage summary (`usage`)

`agenthud-cli usage` reads one **explicitly supplied, already-imported** AgentHUD SQLite database for `codex`, `claude`, `dsh`, `opencode`, `kimi`, `minimaxcode`, `copilot` or `gemini`, or the **explicitly supplied ZCode main database** for `zcode`. It never discovers accounts, reads real credentials or settings, imports, migrates or writes the source database. A symlink `--db` is resolved to its real target before sidecars are located. The command copies the main file and any existing `-wal` or rollback-journal sidecar into a private temporary directory (created with `0700` permissions on Unix; other platforms use the platform temporary directory directly), opens SQLite only on that snapshot, and removes the snapshot afterward; the source is opened only as bytes. `-shm` is only inspected for sidecar consistency metadata and is not copied; the snapshot rebuilds its own. Source existence, length and mtime are compared before and after copying: any change fails and asks for a retry rather than promising consistency with a concurrent writer. Committed WAL rows not yet checkpointed are included; WAL data without `-shm` is recoverable in the private snapshot. An orphan `-shm` without `-wal` is rejected rather than guessing that the main file is complete. A cleanly checkpointed WAL database with no sidecars is read normally. This is a full-file snapshot for every source, including a large ZCode main database: elapsed time and temporary disk space scale with the complete main file plus WAL/journal size, with no partial or row-limited copy; ensure the temporary directory has enough free space. ZCode validation is limited to the repository's known schema markers and key columns with synthetic fixtures, not real user databases or every historical ZCode version.

```sh
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source codex --db /path/to/codex.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source claude --db "/path with spaces/claude.sqlite" --from-ms 1700000000000 --to-ms 1700086400000 --pricing crates/agenthud-core/fixtures/pricing.json
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source opencode --db /path/to/opencode.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source dsh --db /path/to/dsh.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source kimi --db /path/to/kimi.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source minimaxcode --db /path/to/minimaxcode.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source copilot --db /path/to/copilot.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source gemini --db /path/to/gemini-usage-profile.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source zcode --db /path/to/zcode-main-db.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
```

- Required `--source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode` and `--db PATH`. Optional `--from-ms N` is inclusive and `--to-ms N` is exclusive over `started_at` milliseconds (`started_at >= from AND started_at < to`). With neither bound, all rows are included; either side may be supplied alone. Equal bounds are a valid empty range; `from > to` is rejected. A NULL `started_at` is excluded by any bound.
- Source identification uses schema evidence, never the file name, path or row business content. Fixed source-specific index names created on `model_usage` by the desktop importers are authoritative (`idx_codex_model_usage_started`/`idx_codex_mu_session`, `idx_claude_model_usage_started`/`idx_claude_model_usage_updated`/`idx_claude_mu_session`, `idx_dsh_mu_started`/`idx_dsh_mu_updated`/`idx_dsh_mu_session`, `idx_opencode_mu_started`/`idx_opencode_mu_updated`/`idx_opencode_mu_session`, `idx_kimi_model_usage_started`/`idx_kimi_model_usage_updated`/`idx_kimi_mu_session`, `idx_minimaxcode_mu_started`/`idx_minimaxcode_mu_updated`/`idx_minimaxcode_mu_session`), and `event_seq` is a Codex column marker. `dedupe_key` is shared by Claude, DSH, OpenCode, Kimi and MiniMaxCode and is **not** Claude-only. A real schema selecting another supported `--source` fails; conflicting markers, or explicit zcode-sessions/other unsupported source index markers, are rejected even when a supported source is requested. Bare legacy Codex/Claude tables (and a legacy `dedupe_key`-only Claude table) keep the explicit `--source` compatibility fallback; unmarked DSH/OpenCode/Kimi/MiniMaxCode tables, or tables with only ambiguous other-source columns and no fixed source index, cannot be identified and are rejected. Copilot and Gemini share strict **real ordinary** `events`-table validation: `id INTEGER PRIMARY KEY`, known columns, a non-partial `UNIQUE(file,event_key)` identity, fixed owned non-partial indexes, and canonical `usage_total`/`model_usage` views matching the known copilot.sqlite or gemini-usage-*.sqlite definitions; arbitrary views and forged schemas are rejected. Their fixed queries read `events` directly and never execute those views. Copilot requires `cp_time`/`cp_session`/`cp_identity`, deduplicates by `event_key` across the whole database first (owner `file=session_id` preferred, otherwise lexicographically smallest `file`), then filters `legacy=0` and the time window; `usage_total` includes legacy rows while `model_usage` and this CLI exclude them. Gemini requires `gem_time`/`gem_session`/`gem_identity` and its distinct events columns (no cache-write, requests or legacy columns); it deduplicates by `event_key` across the whole database first, preferring files ending in `.jsonl` via SQLite `LIKE '%.jsonl'` (ASCII case-insensitive), otherwise the lexicographically smallest `file`, then applies only the time window. Copilot and Gemini schemas are mutually rejected when the other `--source` is used. ZCode requires an ordinary real `model_usage` table from its explicitly supplied main database (normally `~/.zcode/cli/db/db.sqlite`; never auto-discovered), with fixed non-partial main indexes `model_usage_started_model_idx` starting with `(started_at, model_id)` and `model_usage_session_turn_idx` starting with `(session_id, turn_id)`, both owned by `model_usage`. Trailing extra index columns are tolerated; wrong column order, wrong ownership and partial indexes are rejected. Required token/time key columns must exist, while older compatible main tables may lack newer optional timing/status/retry columns. Path and file names are not evidence; unmarked tables, `zcode_sessions` mirror indexes (`idx_zs_mu_*`), other-source or conflicting markers, and unsupported old structures are rejected. The `zcode_sessions` derived mirror is never opened or joined. The other sources require `model_usage` and columns `started_at`, `model_id`, `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `computed_total_tokens`; older tables without newer optional session/timing/status/retry/project columns work. Missing databases, non-SQLite files, a missing table or missing required columns exit non-zero instead of silently reporting zero.
- Every deduplicated Copilot/Gemini event (and every matching `model_usage` row for the other sources) counts once; `requests` and `retry_count` are metadata and never multiply records, tokens or cost. Zero-token failed rows still count as records. Tokens follow desktop `session_inspect` semantics: output `input_tokens` is prompt-side—`zcode`, `codex`, `dsh`, `opencode` and `minimaxcode` (included sources) use raw input + cache write (raw input already includes cache read); `claude` and `kimi` (separate sources) use non-cache input + cache read + cache write; `copilot` uses stored input directly because it already includes both cache read and write, so never add cache columns again. `gemini` uses the imported input and output directly: stored input already includes cached and tool tokens, stored output already includes thoughts, and cache write is always `0` because its schema has no cache-write column; never add cached, tool or thoughts again. `output_tokens`, `cache_read_tokens` and `cache_write_tokens` are separate clamped column sums; do not add them to `input_tokens` again. Copilot/Gemini `reasoning_tokens` is already contained in `output_tokens`, so never add reasoning again. `opencode` and `minimaxcode` always recompute `total_tokens` as prompt + output because older totals omitted cache writes; for `zcode`, `claude`, `codex`, `dsh`, `kimi`, `copilot` and `gemini`, a positive `computed_total_tokens` wins per row, otherwise prompt + output is used. OpenCode's and MiniMaxCode's `reported_cost_usd` columns are ignored and never mixed into estimates: costs come only from the supplied `--pricing` table. Negative stored counters are normalized to zero **before** both token totals and pricing, so they never make negative cost; positive counts above the same safety limit as `cost` are rejected as unsupported data, not fed into arithmetic.
- `--pricing FILE` is the same read-only USD-per-million table as single `cost` (optional metadata `version`/`note`/`hidden`/`legacy cny` ignored; duplicate model keys rejected). Without it, tokens are still summarized and every row is unpriced. Known models, including explicit zero-price models, are `priced_records`; unknown/missing-price models are retained as `unpriced_records` (not an error, not zero cost).
- Optional `--by-model` adds a `models` array; without that explicit flag the JSON is unchanged and contains no model IDs. Groups use the exact original `model_id` (case, prefix and dots preserved); shared price-lookup normalization is used only for pricing, never to merge groups. Empty and NULL IDs share the unlabeled `model_id: ""` bucket. Groups sort by `total_tokens` descending, then `model_id` ascending, and an empty range gives `models: []`. Each group repeats the summary fields—records, priced/unpriced counts, all five token fields, known-cost `total`/`parts` and optional `cny`—and adds `model_id` and `cost_share`. `cost_share` is a fraction in `0..1` (not a percent; multiply by 100 for percent) of the top-level known positive USD total: it is `null` when the group has no known price (its `total` is null) or when that top-level total is not positive; a known zero-price group with a positive denominator is numeric `0`. Each row is priced once in the same scan for both scopes; grouping preserves the time range, no-price/empty totals and never emits raw rows, session ids or paths.
- Optional `--by-day` adds a `days` array grouped by the system-local calendar date (`YYYY-MM-DD`) of each row's `started_at` epoch milliseconds. Dates sort ascending, only dates with records appear, and an empty range gives `days: []`. It composes independently with `--by-model`: both arrays are emitted without a day/model matrix, and `--by-day` alone exposes no model IDs. Each object has `date` plus the same scope fields as the summary (records, priced/unpriced counts, all five token fields, known-cost `total`/`parts` and optional `cny`) but no `cost_share`. Local dates honor the system timezone across midnight and DST, including pre-1970 negative epoch milliseconds; `--from-ms` is inclusive and `--to-ms` is exclusive before grouping. Only when `--by-day` is used, an unparseable or out-of-range `started_at` fails clearly with no partial JSON; modes without `--by-day` keep their prior compatibility. Rows are priced once in the same checked scan and reused for top-level, model and day scopes.
- Output JSON: `source`, `currency: "USD"`, `records`, `priced_records`, `unpriced_records`, `total_tokens`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, known-cost `total` and `parts` (`non_cache_input`, `cache_read`, `cache_write`, `output`). Costs cover priced records only and, as with `cost`, are null when no record is priced—never zero; a real zero-price record is priced and yields numeric `0`. `--fx RATE` adds `fx_rate` and `cny` (null totals/parts when no record is priced); with `--by-model`, each group's `cny` follows the same rule and is present even when its totals are null. Default output never includes raw rows, model IDs, session IDs or database paths; `--by-model` exposes only the original model IDs in `models[].model_id` and still no raw rows, session IDs or paths. Failures print no partial JSON.
- `agenthud-core`'s default `cli` feature enables the CLI's optional bundled-`rusqlite` and desktop-matching `chrono` (clock) dependencies. Library-only consumers (including the desktop path dependency) disable default features; the pricing and shared Token helpers remain pure calculation with no SQLite or chrono requirement.

### Nine-source reconciliation tests

Default offline tests reconcile all nine usage sources against one shared synthetic fixture ([JSON](crates/agenthud-core/fixtures/usage_reconciliation.json), [schema/insert helper](crates/agenthud-core/tests/support/usage_reconciliation.rs)). The core integration test spawns the real `agenthud-cli usage` process for each source; the desktop `request_logs` test runs its actual summary, model, day-trend and model-day-trend queries against the same per-source SQLite schemas. Five distinct expected groups list their applicable sources (`zcode`/`codex`/`dsh`, `claude`/`kimi`, `opencode`/`minimaxcode`, Copilot events, Gemini events), while every source still gets its own database and schema.

Assertions cover records, totals, output/cache read/write, model sets without duplicates or omissions, timezone-derived local date keys for every fixture timestamp, cost parts and CNY, zero/unknown pricing, Copilot legacy/dedupe, Gemini dedupe, ZCode main indexes, default privacy and unchanged source bytes. Intentional differences are explicit: desktop queries keep raw input while the CLI reports prompt-side input; desktop model lists/trends filter the empty model name while the CLI keeps its `""` bucket; Copilot `usage_total` retains legacy rows while both desktop `request_logs` and the CLI exclude them. Tests use synthetic data only and never read real user databases.

```sh
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline --test cli usage_nine_sources_reconcile_shared_fixture_with_desktop_contract -- --exact
cargo test --manifest-path src-tauri/Cargo.toml --offline request_logs::tests::nine_source_shared_fixture_matches_request_logs_summary_models_and_trends -- --exact
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline --no-default-features --lib
```

The two reconciliation tests are timezone-independent of fixed labels: run them with `TZ=UTC`, `TZ=America/Los_Angeles`, `TZ=America/New_York`, `TZ=Europe/Berlin`, `TZ=Asia/Kolkata` and `TZ=Pacific/Kiritimati` to verify local date keys.

## Build from source

The desktop app uses Tauri 2, Rust, React 19, TypeScript, Vite 7, Tailwind CSS 4 and SQLite. Install Node.js 20.19+ on the 20.x line or 22.12+, npm, stable Rust and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/). From the repository root, run the following commands.

```sh
npm ci
npm run tauri dev
```

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the frontend and preview the island with sample data at `http://localhost:1420/island.html` |
| `npm run build` / `npm run preview` | Type-check and build the frontend / preview the result |
| `npm run test:subscriptions` | Validate synthetic quota samples and test subscription UI logic |
| `npm run test:reports` | Run the cache-card, outcome-card, weekly Markdown and cross-surface report regressions on synthetic data |
| `npm run test:speed` | Check speed calculations |
| `npm run tauri build` | Build installers for the current platform in `src-tauri/target/release/bundle/` |

Frontend entry points include the [tray panel](src/App.tsx), [dashboard](src/dashboard/) and [island](src/island/). The [Rust backend](src-tauri/src/) handles local data collection, quota queries, native windows and sync.

<details>
<summary>Packaging and updates</summary>

The [release workflow](.github/workflows/release.yml) runs on `v*` tags. First commit matching versions in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`. Update signing uses the `TAURI_SIGNING_PRIVATE_KEY` repository secret and optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The public key is in the Tauri configuration.

GitHub Actions builds Windows x64 NSIS and both macOS architectures and publishes signatures and update metadata. For Gitee, maintainers set `GITEE_TOKEN` locally and run [scripts/publish_gitee.sh](scripts/publish_gitee.sh) after the GitHub artifacts are ready. The in-app updater tries GitHub first, then Gitee.

</details>

## Community and license

If AgentHUD saves you a few trips between quota pages, [give it a star on GitHub](https://github.com/codezwx/AgentHUD). When reporting an issue, include your OS, app version and agent name. Redact account details and credentials.

[Report a quota or usage mismatch](https://github.com/codezwx/AgentHUD/issues/new?template=quota.yml) · [Contribute synthetic samples](CONTRIBUTING.md) · [Security contact](SECURITY.md)

[GitHub](https://github.com/codezwx/AgentHUD) · [Gitee](https://gitee.com/codezwx/AgentHUD) · [Issues](https://github.com/codezwx/AgentHUD/issues) · [Release notes](.github/release-notes/)

Thanks to [wisland-zus](https://cnb.cool/shiroki.live/wisland-zus) for the island interactions and modules, [electron-liquid-glass](https://github.com/Meridius-Labs/electron-liquid-glass) for glass rendering and [cc-switch](https://github.com/farion1231/cc-switch) for model pricing data.

### Special thanks

Thanks to [ZipZipPipe](https://genderswapai.com/zh-CN/ai-gijinka) for the character illustrations and to zoefix’s [Agent Speed](https://github.com/zoefix/agent-speed) for the character packs, animation code and speed measurement reference. AgentHUD downloads packs on demand only from AI-Character-Packs on [GitHub](https://github.com/codezwx/AI-Character-Packs) or [Gitee](https://gitee.com/codezwx/AI-Character-Packs).

Desktop speed overlay settings include manual and automatic character updates. By default AgentHUD checks the signed catalog in the background and updates installed official packs. New characters download on demand. Custom and locally edited packs are protected. Installed characters work offline. See the [maintenance notes](doc/character-updates.md).

The [DeepSeek character](https://genderswapai.com/zh-CN/ai-gijinka/deepseek) was designed by 上善无形 and illustrated by ZipZipPipe. Its pack specifies [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). The other 16 original packs state that Agent Speed uses the illustrations with the artist’s permission. The character library in Desktop speed overlay settings lists each artwork link and original notice. The project’s MIT license covers code and does not extend to the character artwork.

[MIT License](LICENSE) · Copyright © 2026 小轩
