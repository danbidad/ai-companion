# Skills

`ai-companion`(`aic`)과 함께 쓰는 오케스트레이션·위임 스킬과 Codex 서브에이전트 역할 정의입니다.

## 구성

| 폴더 | 대상 | 설치 위치 |
| --- | --- | --- |
| `agents/` | Codex, Gemini CLI, Antigravity 앱 및 CLI | `~/.agents/skills/` |
| `codex-roles/` | Codex 서브에이전트 역할 정의 | `~/.agents/codex-roles/` |
| `claude/` | Claude Code | `~/.claude/skills/` |

- `agents/`:
  - `ai-orchestrator`: `aic` CLI / MCP 서버를 호출하는 일반 멀티 에이전트 오케스트레이션 스킬입니다(조정자가 설계·분해·검수 담당).
  - `full-orchestrator`: 메인 에이전트는 순수 조율자만 맡고, `architect` 롤과의 지속적 보고-지시 루프(`aic resume` + `reportStatus` 분기)로 전체 작업을 진행하는 풀 오케스트레이터 스킬입니다.
  - `ai-subagent`: Codex에서는 기본 서브에이전트(`luna_worker`), 그 밖의 에이전트에서는 `aic`를 사용하는 위임 스킬입니다(탐색·테스트 작성·기계적 변경·UI 검증·대량 반복 처리 통합, 세부 런북은 `references/create-test.md`·`../ai-orchestrator/references/verify-ui.md`).
- `codex-roles/`:
  - `luna_worker.toml`: `agents/ai-subagent` 스킬이 호출하는 Codex 서브에이전트 역할 정의입니다.
  - `orchestrator_relay.toml`: MCP 없이 Codex에서 `agents/ai-orchestrator`를 CLI 폴백으로 쓸 때 사용하는 역할 정의입니다.
  - 설치 후 파일 안의 `<HOME>`을 본인 홈 디렉터리 절대 경로로 바꾸고, 각 Codex 계정의 `config.toml`에 `[agents.luna_worker]`·`[agents.orchestrator_relay]`를 등록합니다.
- `claude/`에는 Claude Code용 `ai-orchestrator`와 `full-orchestrator`가 있습니다.

## 설치

macOS와 Linux에서는 다음 명령을 실행합니다.

```sh
cp -r skills/claude/* ~/.claude/skills/
cp -r skills/agents/* ~/.agents/skills/
cp -r skills/codex-roles/* ~/.agents/codex-roles/
```

Windows에서는 PowerShell에서 다음 명령을 실행합니다.

```powershell
Copy-Item skills\claude\* "$HOME\.claude\skills\" -Recurse
Copy-Item skills\agents\* "$HOME\.agents\skills\" -Recurse
Copy-Item skills\codex-roles\* "$HOME\.agents\codex-roles\" -Recurse
```

### Gemini와 Antigravity

Gemini CLI와 Antigravity 앱 및 CLI에서 공용 스킬은 `~/.agents/skills/`에 한 번만 설치하면 됩니다. 독립형 Antigravity IDE에서는 같은 `skills/agents/`의 스킬을 프로젝트의 `.agents/skills/` 또는 전역 `~/.gemini/config/skills/`에 설치합니다. [Gemini CLI 스킬 검색 경로](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/creating-skills.md), [Antigravity 스킬 검색 경로](https://antigravity.google/docs/skills/)

기존 Antigravity 전용 스킬을 설치한 경우 같은 이름의 복사본이 `~/.agents/skills/`보다 우선할 수 있습니다. 공용 스킬로 전환하려면 `~/.gemini/config/skills/` 등에 남은 `ai-orchestrator`와 `full-orchestrator`의 이전 복사본을 검색 경로 밖으로 옮기고, Antigravity CLI의 `/skills`에서 로드된 스킬을 확인합니다. [Antigravity 검색 우선순위](https://antigravity.google/docs/customization-discovery/)

전역 지침을 공유하려면 Codex의 전역 `AGENTS.md`와 `~/.gemini/GEMINI.md`를 같은 원본에 연결할 수 있습니다. Antigravity는 `~/.gemini/AGENTS.md`도 전역 지침으로 읽습니다. [Antigravity 전역 규칙](https://antigravity.google/docs/rules/)

## 사전 준비

- `aic`(`ai-companion`)가 PATH에 있어야 합니다. 저장소 루트에서 `npm link`로 설치할 수 있습니다.
- `aic init`으로 `~/.agents/.ai-companion/config.json`(기본 설정), `~/.agents/.ai-companion/roles.json`(역할 목록), `~/.agents/.ai-companion/accounts.json`(계정 목록)을 만들고 계정과 역할(`aic roles`)을 설정합니다.
- `claude/`의 오케스트레이터 스킬과 `agents/full-orchestrator`에는 `disable-model-invocation: true`가 설정되어 있습니다. `agents/ai-orchestrator`와 `agents/ai-subagent`는 자동 선택될 수 있습니다.
- 이전에 옛 이름(`codex-orchestrator`)이나 별도 서브 스킬(`sol-delegate`, `luna-delegate*`, `luna-explore`, `luna-create-test`, `luna-refactor`, `luna-verify-ui`)을 설치해 두었다면 해당 폴더를 삭제하고 `ai-orchestrator` / `ai-subagent`만 두면 됩니다.
- 계정 정보는 `~/.agents/.ai-companion/accounts.json`에서 직접 읽거나 `aic accounts [에이전트]`, `aic quota [에이전트]`로 확인합니다.
