# Skills

`ai-companion`(`aic`)과 함께 쓰는 오케스트레이션·위임 스킬과 Codex 서브에이전트 스킬 모음입니다. 원본 위치별로 나눠 두었습니다.

## 구성

| 폴더 | 대상 | 설치 위치 |
| --- | --- | --- |
| `agents/` | Codex/공용 에이전트 환경 | `~/.agents/skills/` |
| `codex-roles/` | Codex 서브에이전트 역할 정의 | `~/.agents/codex-roles/` |
| `claude/` | Claude Code | `~/.claude/skills/` |
| `gemini/` | Gemini (Antigravity) | `~/.gemini/config/skills/` |

- `agents/`:
  - `ai-orchestrator`: `aic` CLI / MCP 서버를 호출하는 멀티 에이전트 오케스트레이션 스킬입니다.
  - `luna-subagent`: `aic` 대신 Codex 기본 서브에이전트(`luna_worker`)를 사용하는 Codex 전용 위임 스킬입니다(탐색·테스트 작성·기계적 변경·UI 검증·대량 반복 처리 통합, 세부 런북은 `references/create-test.md`·`references/verify-ui.md`).
- `codex-roles/`:
  - `luna_worker.toml`: `agents/luna-subagent` 스킬이 호출하는 Codex 서브에이전트 역할 정의입니다.
  - `orchestrator_relay.toml`: MCP 없이 Codex에서 `agents/ai-orchestrator`를 CLI 폴백으로 쓸 때 사용하는 역할 정의입니다.
  - 설치 후 파일 안의 `<HOME>`을 본인 홈 디렉터리 절대 경로로 바꾸고, 각 Codex 계정의 `config.toml`에 `[agents.luna_worker]`·`[agents.orchestrator_relay]`를 등록합니다.
- `claude/`, `gemini/`: `aic` CLI(및 MCP)를 호출하는 단일 오케스트레이터 스킬입니다.
  - `ai-orchestrator/SKILL.md`: 오케스트레이터 역할·작업 유형별 위임 기준·`aic` 실행/계정(`--pool`/`--exclude`)/감시/경고/검수 규칙 통합
  - `ai-orchestrator/references/verify-ui.md`: 브라우저 UI 검증 시에만 읽어 쓰는 런북

## 설치

macOS/Linux:

```sh
cp -r skills/claude/* ~/.claude/skills/
cp -r skills/gemini/* ~/.gemini/config/skills/
cp -r skills/agents/* ~/.agents/skills/
cp -r skills/codex-roles/* ~/.agents/codex-roles/
```

Windows PowerShell:

```powershell
Copy-Item skills\claude\* "$HOME\.claude\skills\" -Recurse
Copy-Item skills\gemini\* "$HOME\.gemini\config\skills\" -Recurse
Copy-Item skills\agents\* "$HOME\.agents\skills\" -Recurse
Copy-Item skills\codex-roles\* "$HOME\.agents\codex-roles\" -Recurse
```

## 사전 준비

- `aic`(`ai-companion`)가 PATH에 있어야 합니다. 저장소 루트에서 `npm link`로 설치할 수 있습니다.
- `aic init`으로 `~/.ai-companion/config.json`(기본 설정), `~/.ai-companion/roles.json`(역할 목록), `~/.ai-companion/accounts.json`(계정 목록)을 만들고 계정과 역할(`aic roles`)을 설정합니다.
- `aic` 기반 오케스트레이터 스킬(`claude/`, `gemini/`, `agents/ai-orchestrator`)은 사용자가 명시적으로 호출할 때만 활성화되도록 `disable-model-invocation: true`가 설정되어 있습니다. `agents/luna-subagent`는 Codex 세션에서 자동 선택될 수 있습니다.
- 이전에 옛 이름(`codex-orchestrator`)이나 별도 서브 스킬(`sol-delegate`, `luna-delegate*`, `luna-explore`, `luna-create-test`, `luna-refactor`, `luna-verify-ui`)을 설치해 두었다면 해당 폴더를 삭제하고 `ai-orchestrator` / `luna-subagent`만 두면 됩니다.
- 계정 정보는 `~/.ai-companion/accounts.json`에서 직접 읽거나 `aic accounts [에이전트]`, `aic quota [에이전트]`로 확인합니다.
