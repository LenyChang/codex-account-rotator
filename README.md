# Agent Account Rotator

An Orca plugin that selects a lower-usage **default account for new agent launches**.

It watches Orca's account-usage data for every enabled provider. When the default account reaches **60% used** in the **5-hour** window (configurable from 1% to 99%), it selects the eligible managed account with the lowest usage. An exhausted session or weekly window also triggers selection. Changing the default does not interrupt running work, so it no longer waits for every agent to become idle.

**Existing chats are not migrated.** They can continue consuming their original account past the threshold. This plugin is not a per-chat usage cap or a live load balancer. Switching does not reduce usage already consumed; that only falls as the provider resets its quota windows.

Supported managed-account providers exposed by Orca:

- **Codex**
- **Claude**
- **Antigravity**
- **OpenCode**
- **Devin**

Usage-based rotation works wherever Orca reports usage for the provider (Codex, Claude, and Antigravity today). OpenCode and Devin accounts still appear in the panel and can be switched manually, but Orca does not expose percentage windows for them yet.

> The repository and plugin id are still `codex-account-rotator` for continuity with the first release. The plugin now handles all managed-account providers.

## What it does

- Reads account usage from Orca (`orca account list --json`).
- Shows every managed account, the active account, both the 5-hour and weekly windows, and the threshold state in a sidebar panel and the status bar.
- At the threshold, selects the lowest-usage account below it; account-list order breaks ties.
- Requires successful usage readings no older than five minutes. Error, expired-reset and exhausted-window readings are never treated as free quota.
- Uses the reading's account identity so delayed data after a switch cannot be attributed to the wrong account.
- Checks the default and candidate again immediately before selection, and verifies Orca's confirmation.
- Switches via Orca's own CLI: `orca account select --agent <provider> --account <id>`.
- Shows which percentages are **used**, quota reset times, and a warning when an old account remains above the threshold.
- Optionally shows a notification explaining that only the default was changed.
- Keeps the last switch time and reason per provider. Automatic and manual switches share a cooldown of at least 60 seconds (or the check interval when longer).

## Important limit

Orca's plugin API does not expose account administration. This plugin uses Orca's own command-line tool, which changes the **default account used by new agent launches**. It does **not** move a running chat or terminal to another account mid-session. Existing chats keep the account they were launched with until restarted.

To move an existing chat, use that chat's account switcher in Orca, or restart/resume it with the selected account. The current public plugin API and account CLI do not expose a supported way for this plugin to rebind existing native chats. The plugin does not kill sessions, rewrite their credentials or alter their model/effort selections.

The plugin also does not change Orca's `Switch accounts automatically` setting or pause accounts. It only selects the active default account for the selected providers.

## Settings

Open **Settings → Plugins → Agent Account Rotator**.

| Setting | Default | Meaning |
| --- | --- | --- |
| Enable automatic rotation | on | Turn the automatic switch off without disabling the panel. |
| Switch at usage (%) | `60` | Percentage **used** by the default account, not percentage remaining. Allowed range: `1`–`99`. |
| Usage window | `5-hour (session)` | Choose 5-hour (`session`) or `weekly`. |
| Providers | `all` | Comma-separated ids (`codex, claude, antigravity, opencode, devin`) or `all`. |
| Check interval (seconds) | `60` | How often to read Orca's cached usage. Minimum 15. |
| Notify after switching | on | Show an Orca notification after a successful switch. |

The panel also has **Refresh** and per-provider **Switch now** buttons. Manual selection still requires fresh quota below the threshold, and cannot select an exhausted account. OpenCode/Devin lack percentage usage support, so their manual button selects the next managed account without a quota check.

The old `waitForIdle` setting is ignored in v0.3.0. Waiting for every agent could indefinitely delay a default change, while still failing to move the chats that were consuming quota.

## Permissions

| Capability | Why |
| --- | --- |
| `settings:own` | Read the plugin's own settings. |
| `storage:own` | Remember the last switch time per provider in the plugin's private storage. |
| `agent:read` | Refresh on `agent.status.changed`. |
| `notifications:show` | Show the optional switch notification. |

`execution` is `trusted-worker` because the worker runs Orca's CLI with fixed arguments and no shell. CLI responses include account metadata; emails are discarded and never shown, logged or stored by the plugin. The worker does not make direct network requests or collect telemetry. Orca may refresh provider usage when the CLI reads accounts.

## Install

From Orca's plugin marketplace (community catalog), search for **Agent Account Rotator**, or run:

```sh
orca plugin install LenyChang/codex-account-rotator
```

Orca asks for approval before the trusted worker runs.

## Development

```sh
orca plugin validate .
orca plugin test .
npx tsc -p .
orca plugin dev load .
```

`orca plugin test .` runs the worker and panel tests with Orca's plugin runtime and mock host. Worker integration tests inject a fake CLI: they never select real accounts. `orca plugin check .` renders the panel against mock scenarios. The tests do not need an Orca window. Confirm that the runner prints a test count; a Node shim that reports an Electron executable can cause older Orca runners to launch that app instead of executing tests. Use a real Node executable on PATH for verification.

## License

MIT
