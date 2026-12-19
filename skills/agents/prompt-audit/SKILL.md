---
name: prompt-audit
description: 프롬프트·시스템 프롬프트·도구 설명(tool description)·에이전트 지침 파일(AGENTS.md, CLAUDE.md, GEMINI.md, SKILL.md, 서브에이전트·규칙 파일)에서 구형 모델용 과잉 지시(cruft), 프로젝트 변화로 낡은 사실, 파일 간 충돌, 계약이 부실한 도구 설명을 진단하고 감사 보고서와 제안 diff를 생성한다. 사용자가 /prompt-audit을 호출하거나 "프롬프트 감사", "지침 정리·점검", "AGENTS.md/CLAUDE.md/스킬 점검", "구형 프롬프트 패턴 찾기" 등을 요청할 때 사용한다. 에이전트 런타임·루프·컨텍스트 관리 코드 자체의 감사는 harness-audit을 사용한다.
license: Apache-2.0 (adapted from anthropics/skills; see LICENSE.txt)
---

# Prompt Audit

프롬프트·도구 설명·에이전트 설정 파일에서 **현재 모델이나 현재 저장소에 더 이상 맞지 않는 구체적 지시**를 찾아내고, 근거가 있는 수정안만 제안하는 읽기 전용 감사 스킬이다. 목표는 분량을 줄이는 것이 아니라 "모든 토큰이 제 값을 하게 만드는 것"이다.

> 이 스킬은 Anthropic의 `anthropics/skills` (`shared/prompt-audit.md`, Apache-2.0)를 독립 스킬 및 멀티 에이전트·멀티 모델 환경에 맞게 보완한 버전이다.

## 실행 순서

1. 아래 **멀티 에이전트·멀티 모델 적용 규칙**을 먼저 확인한다.
2. [references/prompt-audit-guide.md](references/prompt-audit-guide.md)를 끝(Step 7)까지 읽은 뒤 Step 0부터 순서대로 실행한다. 가이드를 요약해서 돌려주지 말고 실제로 감사를 수행한다.
3. 필요한 경우에만 보조 문서를 추가로 읽는다.
   - 타깃이 Claude 모델/Claude API이거나 마이그레이션 중일 때: [references/model-migration.md](references/model-migration.md)의 해당 타깃 섹션, 필요 시 [references/claude-api-quickref.md](references/claude-api-quickref.md)
   - Group 4에서 캐시 무효화 패턴을 점검할 때: [references/prompt-caching.md](references/prompt-caching.md)
   - 에이전트 루프·컨텍스트 관리·서브에이전트 런타임 코드가 함께 발견되었을 때: 보고서에서 `harness-audit`([../harness-audit/SKILL.md](../harness-audit/SKILL.md))을 다음 단계로 안내한다(동시 요청 시 `harness-audit`의 경로·검색·보안 규칙을 우선 적용한다).

## 멀티 에이전트 · 멀티 모델 적용 규칙

아래 규칙은 `references/prompt-audit-guide.md`의 Claude 전용 전제를 멀티 에이전트·멀티 모델 환경에 맞게 확장한다. 충돌 시 아래 규칙을 우선한다.

### 1. 인벤토리 확장 (Step 1)
원본이 열거한 `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.claude/rules/`, `.cursorrules`, `SKILL.md`에 더해 아래 설정 표면도 함께 인벤토리 대상에 포함한다.
- `GEMINI.md`, `CODEX.md`, `COMMON.md`(상위 지침에서 `@` 등으로 참조하는 프로젝트 공용 지침 포함)
- `.agents/`, `.codex/`, `.gemini/`, `.cursor/rules/`, `.github/copilot-instructions.md` 아래의 스킬·규칙·역할 정의(`.toml`/`.md`)·커스텀 커맨드·서브에이전트 정의
- 에이전트가 세션 간 유지하는 프로젝트 내 메모리·핸드오프 템플릿

### 2. 비밀 정보 보호 확장 (Step 1)
원본의 `.env*`, 인증서·키, `.mcp.json`, `.claude/settings*.json`에 더해 아래 파일도 비밀 정보가 담길 수 있으므로 읽거나 인용하지 않는다.
- `.codex/auth*`, `.codex/config.toml`의 인증/토큰/헤더 영역
- `.gemini/` 아래 자격 증명·토큰·설정 파일
- 기타 IDE/에이전트 MCP·토큰 설정 파일

Step 5 보고서의 고정 안내 문구는 그대로 유지하되, 제외 대상에 해당 에이전트 설정 파일이 포함되었음을 가정 항목에 함께 적는다.

### 3. 타깃 모델과 비-Claude 환경 처리 (Step 0, Group 4)
- **Group 1(낡은 프롬프트 패턴), Group 2(취약한 스킬·설정·사실 불일치·충돌), Group 3(도구 설명 계약)**은 Claude, OpenAI/Codex(GPT-5 계열), Gemini 등 최신 프런티어 모델 전반에 공통 적용한다.
- **Group 4(요청 설정·아키텍처)** 중 공급자 중립 항목(캐시 친화 배치, 결정론적 파이프라인의 불필요한 LLM 호출, 중복 전문가 서브에이전트, 토큰 회계 부재, 측정 없는 예산 카운트다운)은 모든 공급자에 적용한다.
- **Claude API 전용 항목**(`thinking: {type: "disabled"}`·`budget_tokens` 오류, preserved-thinking 히스토리 편집 제약, Claude 베타 헤더, `references/model-migration.md`의 Claude 모델별 behavioral shifts)은 타깃이 Claude 모델/API일 때만 적용한다. 타깃이 비-Claude 모델이면 해당 항목은 `not applicable (non-Claude target)`로 표시하고, 공급자 전환을 제안하거나 타사 API 사양을 기억에 의존해 추정하지 않는다.
- 여러 모델/에이전트가 함께 읽는 공용 지침(`AGENTS.md`, `.agents/skills/*`)을 감사할 때는 Step 0 가정에 "공용 멀티모델 지침"임을 명시하고, 특정 모델 전용 우회 문구가 다른 모델에 해를 주는지 여부까지 함께 평가한다.

### 4. 후속 안내 (Step 5)
원본의 `/claude-api build-eval`, `/claude-api cost-optimize`, `/claude-api latency-optimize` 명령은 Claude Code 전용이므로, 이 스킬에서는 설치되지 않은 슬래시 커맨드 대신 필요한 다음 행동(예: "핵심 변경은 소규모 eval을 먼저 구성해 검증", "하네스 코드는 `harness-audit`으로 점검")을 평문으로 안내한다.

## 결과물과 수정 원칙

- **기본 동작은 읽기 전용 제안**이다. 항상 ① **감사 보고서**(Step 5: 가정, 요약, 그룹별 건수, 신뢰도순 항목별 `file:line`·인용·패턴·사유·신뢰도·액션)와 ② **제안 diff**(Step 6: High/Medium 신뢰도의 구체적 수정 hunk, 항목당 1 hunk) 두 가지를 모두 작성하고 멈춘다.
- 사용자가 명시적으로 적용을 요청하지 않는 한 파일을 직접 수정하지 않는다. 적용을 요청받은 경우에도 `flag` 항목, Low 신뢰도 항목, Group 2의 확인 전용(proposed-only) 항목은 자동 적용에서 제외한다.
- 근거가 부족하거나 패턴에 연결할 수 없으면 억지로 지적하지 않는다. 문제가 없으면 "깨끗함(변경 없음)"이 정상 결과다.
