# ai-subagent · Codex

Codex에서는 Codex 서브에이전트로 Luna 작업자를 띄운다. 위임 판단, 전달 항목, 작업자 절차는 [../SKILL.md](../SKILL.md)를 따르고, 여기에는 작업자를 띄우는 방법만 둔다.

## 작업자 생성

- spawn 도구에 `agent_type: "luna_worker"`, `fork_turns: "none"`을 지정한다. 모델·추론 강도와 재위임 금지는 역할 정의(`~/.agents/codex-roles/luna_worker.toml`)가 정하므로 `model`·`reasoning_effort`를 지정하지 않고 메시지에 옮기지 않는다.
- spawn 도구의 역할 목록에 `luna_worker`가 없으면 띄우지 말고 "현재 계정 config.toml에 `[agents.luna_worker]` 등록이 없다"고 사용자에게 알리고 멈춘다.
- 후속 작업은 같은 서브에이전트에 메시지로 이어 맡긴다.
