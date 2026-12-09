# Vendored codex-companion

- Source repository: https://github.com/Crazytieguy/codex-plugin-cc (third-party fork).
- Source commit: `2839c37`; plugin version: `1.0.25`.
- Copied from the locally patched installation, rather than a clean upstream checkout.
- Apache-2.0 licensing and notices are retained verbatim in `LICENSE` and `NOTICE`.
- Plugin installation is not required. Keep `scripts/`, `prompts/`, `schemas/`, and `.claude-plugin/plugin.json` in their current relative layout.

## Local changes relative to the source commit

The marketplace source scripts and patched installation scripts were compared before vendoring.

| File | Local change |
| --- | --- |
| `scripts/codex-companion.mjs` | Preserve task-only, per-invocation `--danger` sandbox selection and metadata; inject the orchestrator progress/inactivity monitor and forward progress events; remove the now-unused `--capabilities` subcommand during vendoring. |
| `scripts/lib/codex.mjs` | Forward non-final primary assistant progress messages as `workerReport` events for the orchestrator monitor. |
| `scripts/lib/help.mjs` | Document `--danger`, sandbox modes, permissions, and the need to repeat sandbox options on resume; state the 4-minute silence warning. |
| `scripts/lib/stall-watchdog.mjs` | Default silence warning threshold raised from 3 to 4 minutes (`DEFAULT_WARN_MS` 240000), matching the orchestrator monitor in `scripts/task-monitor.mjs`. |
| `scripts/lib/render.mjs` | Render sandbox information in task results, status details, and stored results. |
| `scripts/session-lifecycle-hook.mjs` (excluded) | The installed local patch suppresses automatic session help injection; the hook is not included in this bundle. |

## Exclusions

Plugin integration directories `hooks/`, `commands/`, `skills/`, and `.in_use/` are omitted. Also omitted: `scripts/session-lifecycle-hook.mjs`, `scripts/cleanup-stale-jobs.mjs`, and the shell shim `scripts/codex-companion`. Retained code does not import these excluded files. The wrapper supplies the monitor from the skill's own `scripts/task-monitor.mjs`.
