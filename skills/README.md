# Skills

`ai-companion`(`aic`)과 함께 쓰는 에이전트 스킬 모음입니다. 원본 위치별로 나눠 두었습니다.

## 구성

| 폴더 | 대상 | 설치 위치 |
| --- | --- | --- |
| `agents/` | Codex/공용 에이전트 환경 | `~/.agents/skills/` |
| `claude/` | Claude Code | `~/.claude/skills/` |
| `gemini/` | Gemini (Antigravity) | `~/.gemini/config/skills/` |

- `agents/codex-orchestrator`: 자체 스크립트·스키마·테스트를 포함한 완결형 번들입니다. 사용 전에 `references/accounts.json`의 `example` 항목을 본인의 Codex 홈 경로로 바꾸거나 계정을 추가하세요.
- `claude/`, `gemini/`: `aic` CLI를 호출하는 얇은 스킬입니다.
  - `codex-orchestrator`, `codex-account`
  - `sol-delegate`
  - `luna-delegate`, `luna-delegate-create-test`, `luna-delegate-explore`, `luna-delegate-refactor`, `luna-delegate-verify-ui`

## 설치

macOS/Linux:

```sh
cp -r skills/claude/* ~/.claude/skills/
cp -r skills/gemini/* ~/.gemini/config/skills/
cp -r skills/agents/* ~/.agents/skills/
```

Windows PowerShell:

```powershell
Copy-Item skills\claude\* "$HOME\.claude\skills\" -Recurse
Copy-Item skills\gemini\* "$HOME\.gemini\config\skills\" -Recurse
Copy-Item skills\agents\* "$HOME\.agents\skills\" -Recurse
```

## 사전 준비

- `aic`(`ai-companion`)가 PATH에 있어야 합니다. 저장소 루트에서 `npm link`로 설치할 수 있습니다.
- `aic init`으로 `~/.ai-companion/config.json`을 만들고 계정과 역할(`aic roles`)을 설정합니다.
- 스킬은 모두 사용자가 명시적으로 호출할 때만 활성화되도록 `disable-model-invocation: true`가 설정되어 있습니다.
- 계정 이름과 사용 계정 표는 각 프로젝트의 `AGENTS.md`(`CLAUDE.md`)와 `aic accounts codex`를 따릅니다.
