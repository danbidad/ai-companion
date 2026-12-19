# Claude API Quick Reference (Audit Excerpt)

Extracted from Anthropic's `anthropics/skills` (`skills/claude-api/SKILL.md`, Apache-2.0) to support Claude-route checks in `prompt-audit` and `harness-audit`. Apply these sections only when auditing a Claude API route.

---

## Compaction

**Beta, Fable 5/5.1/5.2, Opus 5.5, Opus 5, Opus 4.8, Opus 4.7, Opus 4.6, Sonnet 5.5, Sonnet 5, Sonnet 4.6, and Claude Haiku 5.5.** For long-running conversations that may exceed the 1M context window, enable server-side compaction. The API automatically summarizes earlier context when it approaches the trigger threshold (default: 150K tokens). Requires beta header `compact-2026-01-12`.

Append `response.content` (not just the text) back to `messages` on every turn so compaction blocks are preserved; extracting only the text string silently loses compaction state.

---

## Task Budgets

**Beta, Claude Opus 5 / Claude Opus 5.5 / Fable 5 / 5.1 / 5.2 / Mythos 5 / 5.1 / 5.2 / Claude Sonnet 5.5 / Claude Haiku 5.5 / Opus 4.8 / 4.7 (not Claude Sonnet 5).** A task budget gives Claude a token ceiling for an agentic loop so it paces itself and finishes gracefully instead of being cut off — distinct from `max_tokens`, which is an enforced per-response ceiling the model cannot see.

- Minimum `total`: **20,000** tokens.
- Passed inside `output_config` on `client.beta.messages.stream(...)` with beta flag `task-budgets-2026-03-13` (use streaming so high `max_tokens` does not hit HTTP timeouts).
- Fields: `type` (`"tokens"`), `total`, and optional `remaining` (defaults to `total`). Leave `remaining` unset in normal append-only loops so the server tracks the countdown itself; pass `remaining` only when compacting or rewriting history outside server-side compaction. Never send `remaining` with threshold/on-demand compaction or a compaction block (400).
- Distinct from Managed Agents session budgets (hard dollar-denominated platform caps); a task budget is advisory and token-denominated.

---

## Mid-Conversation System Messages

**Claude Opus 5, Claude Opus 5.5, Claude Opus 4.8, Fable 5 / 5.1 / 5.2, Mythos 5 / 5.1 / 5.2, Claude Sonnet 5.5, and Claude Haiku 5.5; not Claude Sonnet 5; no beta header.** Append `{"role": "system", "content": "..."}` to `messages` (not top-level `system`) to add an operator instruction mid-conversation without invalidating the cached prefix.

- Placement: must follow a `user` message (or an `assistant` message ending in server-tool use), and must be the last entry in `messages` or followed by an `assistant` turn (cannot be `messages[0]`).
- Per-message effort extension: `output_config: {effort: ...}` with `content: []` (beta `mid-conversation-output-config-2026-07-01`) changes effort for later turns without a cache reset; an effort-only message is exempt from the placement rules above.
- Turn-scoped reminder: `clear_at: "next_user_message"` (beta `mid-conversation-system-clear-at-2026-08-21`) renders for one turn and stays cleared in transcript — never delete earlier copies (deleting invalidates later preserved-thinking blocks). Without that beta, use a text block after tool results and keep earlier copies.

---

## Client config

- `timeout` default: 10 min (Go: non-streaming Messages requests only). Units differ by SDK: Python/Ruby use seconds; TypeScript uses milliseconds; Go uses `option.WithRequestTimeout(time.Duration)`; Java uses `Duration`; C# uses `TimeSpan`.
- TypeScript scales the default up to 60 min for large `max_tokens` on non-streaming requests; Java does so for streaming requests (Java non-streaming scales 30s–10 min).
- `max_retries` / `maxRetries` default: 2 (retries 408/409/429/5xx + connection errors unless `x-should-retry` says otherwise). Timeouts are retried, so wall-clock time can reach `timeout * (max_retries + 1)`.

---

## `max_tokens` defaults

- Do not lowball `max_tokens`: thinking tokens count toward it, and hitting the cap truncates output mid-thought.
- Non-streaming requests: default around `~16000` (keeps responses under SDK HTTP timeouts).
- Streaming requests: default around `~64000` (up to 128K on models that support 128K output, using streaming to avoid HTTP timeouts).
- Go lower only with a concrete reason (classification `~1024`, deliberate short outputs, hard cost caps, or `max_tokens: 0` for cache pre-warming).
