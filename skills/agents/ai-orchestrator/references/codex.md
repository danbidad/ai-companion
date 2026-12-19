# ai-orchestrator · Codex

`$ai-orchestrator`로 호출한다. 공통 규칙은 [../SKILL.md](../SKILL.md)를 따르고, 여기에는 Codex에서 도구를 부르는 방법만 둔다.

## 도구

- 단순 위치 찾기는 `rg`로 직접 한다.
- UI 시안을 분리할 때는 Codex 서브에이전트를 띄워 맡긴다.
- `aic`는 샌드박스 밖 상태(계정·작업 기록)를 쓰므로, 샌드박스 안에서 막히면 `exec_command`에 `sandbox_permissions: "require_escalated"`와 `prefix_rule: ["aic"]`를 준다.

## MCP 방식 (권장)

`CODEX_HOME`의 `config.toml`에 `ai_companion` MCP 서버가 등록되어 있으면 공통 문서의 MCP 도구를 직접 호출한다.

```toml
[mcp_servers.ai_companion]
command = "aic"
args = ["mcp"]
tool_timeout_sec = 3600
```

`wait_events`는 오래 막혀 있을 수 있으므로 `tool_timeout_sec`를 넉넉히 둔다.

## CLI 방식 (폴백)

MCP가 없으면 공통 문서의 CLI 명령을 `exec_command`로 실행한다. `aic watch`를 기다리는 동안 조정자가 막히지 않게 하려면 `orchestrator_relay` 역할 서브에이전트(`~/.agents/codex-roles/orchestrator_relay.toml`, `config.toml`의 `[agents.orchestrator_relay]`로 등록)에 명령 한 줄을 넘겨 실행·감시를 맡긴다. 릴레이는 기동 JSON을 `send_message`로 돌려주고 알림이나 종료까지 `aic watch`를 붙잡는다.
