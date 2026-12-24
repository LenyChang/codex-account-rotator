# Agent Account Rotator

An Orca plugin that rotates your managed agent accounts **before** one hits its usage limit.

It watches Orca's own account-usage data for every enabled provider and, when the active account reaches a configurable threshold (default **60%** of the **5-hour** window), switches that provider's default account to the next managed account that is below the threshold. By default it waits until working agents finish their current turn before switching.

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
- At the threshold, picks the next managed account in Orca's account-list order whose selected window is below the threshold.
- Waits for working agents to finish their current turn when **Wait for the current turn to finish** is on.
- Switches via Orca's own CLI: `orca account select --agent <provider> --account <id>`.
- Optionally shows an Orca notification after a successful switch.
- Keeps the last switch time per provider so a worker restart does not immediately rotate again.

## Important limit

Orca's plugin API does not expose account administration. This plugin uses Orca's own command-line tool, which changes the **default account used by new agent launches**. It does **not** move a running chat or terminal to another account mid-session. Existing chats keep the account they were launched with until restarted.

If you want a running chat to continue on another account, use Orca's account switcher / restart the session after the plugin switches, or rely on Orca's built-in automatic switching at the usage limit.

The plugin also does not change Orca's `Switch accounts automatically` setting or pause accounts. It only selects the active default account for the selected providers.

## Settings

Open **Settings → Plugins → Agent Account Rotator**.

| Setting | Default | Meaning |
| --- | --- | --- |
| Enable automatic rotation | on | Turn the automatic switch off without disabling the panel. |
| Switch at usage (%) | `60` | Threshold for the active account. Allowed range: `1`–`99`. |
| Usage window | `5-hour (session)` | Choose 5-hour (`session`) or `weekly`. |
| Providers | `all` | Comma-separated ids (`codex, claude, antigravity, opencode, devin`) or `all`. |
| Wait for the current turn to finish | on | Do not switch while any agent is working. |
| Check interval (seconds) | `60` | How often to read Orca's cached usage. Minimum 15. |
| Notify after switching | on | Show an Orca notification after a successful switch. |

The panel also has **Refresh** and per-provider **Switch now** buttons. **Switch now** rotates that provider to its next managed account immediately, even below the threshold.

## Permissions

| Capability | Why |
| --- | --- |
| `settings:own` | Read the plugin's own settings. |
| `storage:own` | Remember the last switch time per provider in the plugin's private storage. |
| `agent:read` | React to `agent.status.changed` and count working agents before switching. |
| `workspace:read` | Read workspace agent status so "wait for idle" covers every project. |
| `notifications:show` | Show the optional switch notification. |

`execution` is `trusted-worker` because Orca only lets a worker run commands. The worker runs Orca's CLI with fixed arguments and no shell. It does not read or store account emails, does not make network requests, and does not collect telemetry. Account data stays in the local Orca process and the plugin's own storage.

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

`orca plugin test .` runs the worker and panel tests with Orca's real plugin runtime and mock host. `orca plugin check .` renders the panel against mock scenarios; on some local Electron builds it may fail before running plugin code (the check harness exits with code 0). The tests do not need an Orca window.

## License

MIT
