# Codex Account Rotator

An Orca plugin that rotates your managed Codex accounts **before** one hits its usage limit.

It watches Orca's own account-usage data and, when the active account reaches a configurable threshold (default **60%** of the **5-hour** window), switches the default Codex account to the next managed account that is below the threshold. By default it waits until working agents finish their current turn before switching.

## What it does

- Reads Codex account usage from Orca (`orca account list --json`).
- Shows every managed account, the active account, both the 5-hour and weekly windows, and the threshold state in a sidebar panel and the status bar.
- At the threshold, picks the next managed account in Orca's account-list order whose selected window is below the threshold.
- Waits for working agents to finish their current turn when **Wait for the current turn to finish** is on.
- Switches via Orca's own CLI: `orca account select --agent codex --account <id>`.
- Optionally shows an Orca notification after a successful switch.
- Keeps the last switch time so a worker restart does not immediately rotate again.

## Important limit

Orca's plugin API does not expose account administration. This plugin uses Orca's own command-line tool, which changes the **default account used by new agent launches**. It does **not** move a running chat or terminal to another account mid-session. Existing chats keep the account they were launched with until restarted.

If you want a running chat to continue on another account, use Orca's account switcher / restart the session after the plugin switches, or rely on Orca's built-in automatic switching at the usage limit.

The plugin also does not change Orca's `Switch accounts automatically` setting or pause accounts. It only selects the active default Codex account.

## Settings

Open **Settings → Plugins → Codex Account Rotator**.

| Setting | Default | Meaning |
| --- | --- | --- |
| Enable automatic rotation | on | Turn the automatic switch off without disabling the panel. |
| Switch at usage (%) | `60` | Threshold for the active account. |
| Usage window | `5-hour (session)` | Choose 5-hour (`session`) or `weekly`. |
| Wait for the current turn to finish | on | Do not switch while any agent is working. |
| Check interval (seconds) | `60` | How often to read Orca's cached usage. Minimum 15. |
| Notify after switching | on | Show an Orca notification after a successful switch. |

The panel also has **Refresh** and **Switch now** buttons. **Switch now** rotates to the next managed account immediately, even below the threshold.

## Permissions

| Capability | Why |
| --- | --- |
| `settings:own` | Read the plugin's own settings. |
| `storage:own` | Remember the last switch time in the plugin's private storage. |
| `agent:read` | React to `agent.status.changed` and count working agents before switching. |
| `workspace:read` | Read workspace agent status so "wait for idle" covers every project. |
| `notifications:show` | Show the optional switch notification. |

`execution` is `trusted-worker` because Orca only lets a worker run commands. The worker runs Orca's CLI with fixed arguments and no shell. It does not read or store account emails, does not make network requests, and does not collect telemetry. Account data stays in the local Orca process and the plugin's own storage.

## Install

From Orca's plugin marketplace (community catalog), search for **Codex Account Rotator**, or run:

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
