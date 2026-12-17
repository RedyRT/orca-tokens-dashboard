# Tokens Dashboard for Orca

Standalone Orca port of the Paseo Tokens Dashboard. Requires **Orca desktop 1.4.269 or newer** with isolated plugin frames. No npm install, build step, network service or Paseo installation is required.

## Install

Enable plugins in Orca's **Settings → Plugins** if they are off. To install or update a copy installed from a local folder, run:

```powershell
orca plugin install "D:\GitHub Projects\Orca Tokens Dashboard"
```

Orca reports the access requested and prints the exact command with `--approve <fingerprint>`. Review it and run that command if you trust the source. Orca requires **Full access** because the background worker reads local files.

In **1.1.1**, the dashboard is back in Orca's right sidebar. Open a workspace and click the **Tokens Dashboard** chart icon. The **+** menu is not needed.

## Data and settings

- English by default; switch to Русский in the dashboard panel or the plugin's settings. The active Orca theme applies automatically. The `End of chart period` setting switches between the last matching activity and current time.
- Token, cost, cache, session, and tool charts include local OMP/Pi JSONL history and the local OpenCode SQLite database. The default roots are `~/.omp/agent/sessions`, `~/.pi/agent/sessions` and `~/.local/share/opencode`; override each with an absolute directory in the plugin settings if the agent stores sessions elsewhere. OpenCode reads `opencode.db` (and `opencode-<channel>.db`) from its data folder, following `XDG_DATA_HOME` and `OPENCODE_DB` when the setting is blank. Workspace filtering uses the directory recorded in the journal or OpenCode session.
- The dashboard includes OMP/Pi/OpenCode sessions created outside Orca if their stores are in the same roots. Other agents, remote hosts and WSL-only paths are not collected automatically. This is not Orca's subscription-quota meter.
- On first open, the worker indexes the stores and starts watching them. Complete new records update the history through Orca events, without fixed-interval polling. Partial lines and in-flight OpenCode steps are not counted. The plugin opens the OpenCode database read-only and reads journals without writing to them; it keeps only an in-memory index of measurements and identifiers. It does not persist prompts or tool inputs/results, read credentials directly, or send telemetry.
- OpenCode usage comes from settled assistant steps and completed compactions in the `session_v2`/`session_message`/`session_part` schema, and from the legacy `session`/`message`/`part` tables on 1.x databases. Input includes cache reads and writes, output includes reasoning, and cost is OpenCode's recorded USD estimate. OpenCode's per-session totals also include auxiliary title or cache-warming calls that have no transcript row, so charted totals can be slightly lower. Changes update incrementally; **Refresh** rereads the database fully.
- Cost is the estimate in the source, not an invoice. Cache tokens are included in the input total, not added twice. Unknown measurements remain unknown; the horizontal baseline only connects empty intervals visually. Auxiliary model calls add actual usage, not another conversation response.
- **Usage limits** uses the optional `omp` CLI on Orca's `PATH` and OMP's existing provider sign-ins. It shows remaining quota by provider window (for example OpenAI Codex and OpenCode Go) and available reset credits, independently of the history filters. It checks on open, once a minute while visible, on return to the tab, and on Refresh. OMP may serve a cached report; the card shows when OMP last checked each provider. If a check fails, the last available values stay visible with a warning. Account emails and IDs are not sent to the panel.
  On Windows, use the native `omp.exe` on Orca's `PATH`; the worker does not run shell shims such as `omp.cmd`.

## Checks

```powershell
node --test test/*.test.mjs
orca plugin validate .
```
