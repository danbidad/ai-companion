---
name: harness-audit
description: AI 에이전트 하네스 코드(루프·턴/시간/비용 제한, 도구 실행·결과 포맷·에러 처리, 컨텍스트 압축·세션 리셋, 서브에이전트·리뷰어 단계, 주입 리마인더, 요청 설정·타임아웃·세션 시작/재개 훅)에서 구형 모델 전제로 남아 있는 가드와 구조적 병목을 감사하고 보고서·제안 diff·검증 계획을 생성한다. 사용자가 /harness-audit을 호출하거나 "하네스 감사", "에이전트 루프·도구·컨텍스트 관리 점검", "불필요한 가드/서브에이전트 구조 점검" 등을 요청할 때 사용한다. 프롬프트 텍스트·AGENTS.md·CLAUDE.md·스킬 문서 자체의 감사는 prompt-audit을 사용한다.
license: Apache-2.0 (adapted from anthropics/skills; see LICENSE.txt)
---

# Harness Audit

에이전트를 둘러싼 하네스 코드에서 **구형 모델의 한계를 전제로 쌓인 가드, 잘못 고정된 모델별 설정, 모델과 무관한 구조적 결함**을 찾아내고, 측정 기반의 수정안(감사 보고서 + 제안 diff + 검증 계획)을 제시하는 읽기 전용 감사 스킬이다.

> 이 스킬은 Anthropic의 `anthropics/skills` (`shared/harness-audit.md`, Apache-2.0)를 독립 스킬 및 멀티 공급자·멀티 에이전트 환경에 맞게 보완한 버전이다.

## 실행 순서

1. 아래 **멀티 공급자 · 멀티 모델 적용 규칙**을 먼저 확인한다.
2. [references/harness-audit-guide.md](references/harness-audit-guide.md)를 끝(Step 7)까지 읽은 뒤 Step 0부터 순서대로 실행한다. 가이드를 요약해서 돌려주지 말고 실제로 감사를 수행한다.
3. 감사 과정에서 해당 영역이 나올 때 보조 문서를 읽는다.
   - Group 4 공통 점검 및 보고서 형식 기준: [../prompt-audit/references/prompt-audit-guide.md](../prompt-audit/references/prompt-audit-guide.md)
   - Claude API 라우트가 있는 경우: [references/model-migration.md](references/model-migration.md)(타깃 모델 섹션) 및 [references/claude-api-quickref.md](references/claude-api-quickref.md)
   - 도구 설계·스탈니스 체크·스킬화 참고: [references/agent-design.md](references/agent-design.md), [references/tool-use-concepts.md](references/tool-use-concepts.md)
   - 캐싱·비용·eval 검증 계획 참고: [references/prompt-caching.md](references/prompt-caching.md), [references/cost-optimization.md](references/cost-optimization.md), [references/evals/cost-hillclimb.md](references/evals/cost-hillclimb.md), [references/evals/eval-hillclimb.md](references/evals/eval-hillclimb.md)

## 멀티 공급자 · 멀티 모델 적용 규칙

아래 규칙은 `references/harness-audit-guide.md`의 Claude 전용 제약을 멀티 공급자·범용 에이전트 하네스 환경에 맞게 확장한다. 충돌 시 아래 규칙을 우선한다.

### 1. 비-Claude 하네스 중단 규칙 재정의 (Step 0)
원본 Step 0에는 *"Claude를 호출하는 라우트가 없으면 중단한다"*는 규칙이 있으나, 이 스킬에서는 **중단하지 않고 범용 하네스 감사를 수행한다.**
- 감지된 공급자(OpenAI/Codex, Gemini, 로컬/멀티 공급자, 코딩 에이전트 오케스트레이터 등)와 타깃 모델을 Step 0 가정에 명시한다.
- 공급자 전환(예: 다른 SDK를 Anthropic SDK로 바꾸는 제안)은 하지 않는다.
- **모든 공급자에 공통 적용하는 항목**:
  - **Group H1**(구형 모델용 가드: read-before-edit 강제, 필수 todo/think 도구, 고정 스프린트 리셋, 개방형 작업의 고정 단계 체인, 매 스텝 리뷰어, 중복/분절 전문가 서브에이전트, 전체 도구 상시 로딩, 과도하게 좁은 단일 동작 도구)
  - **Group H2**(모델별 설정: 위임, 검증, 진행 보고, 자율성, 도구 호출 트리거·배칭 — 타깃 모델의 공식 행동 변화 문서가 없으면 추측으로 방향을 단정하지 않고 provenance 확인 후 `measure`로 보고한다)
  - **Group H3 중 공급자 중립 항목**(측정 없는 턴/스텝/시간 캡·타임아웃, 모델에 보이지 않는 제한, 압축과 충돌하는 잔여 컨텍스트 카운트다운, `tool_result` 내부 리마인더 주입, 재추출 강제 루프, fire-then-poll/거짓 알림 약속, 과도하게 넓은 거부 메시지, 프롬프트에만 의존하는 보안 경계)
  - **Group H4**(모델 무관 결함: 캐시 깨기 습관, 표시 없는 출력 절단·성공처럼 보이는 실패, 대용량 도구 결과의 줄별 오버헤드, 텍스트 파싱 도구 호출, 빈 응답 수용, 프롬프트와 하네스 동작 불일치, 비멱등 시작/재개 훅)
  - **Worth adding**(무인 실행 시 고장 보고 도구, 날짜·경과 시간 제공), **Keep list**, **Step 5–7**
- **Claude 라우트에만 적용하는 항목**: `references/model-migration.md` 기반 호환성/행동 변화, Anthropic `task_budget` 최소치(20K), `clear_at`·mid-conversation system message 베타, Anthropic 서버사이드 compaction 기본 트리거(150K), preserved-thinking 히스토리 편집 제약. 비-Claude 라우트에서는 해당 항목을 `not applicable (non-Claude provider)`로 표시하고, 타사 API 기본값이나 제한을 기억에서 지어내지 않는다.

### 2. 비밀 정보 보호 확장 (Step 1)
원본의 `.env*`, 인증서·키, `.claude/settings*.json`, `.mcp.json`(루트 `.mcp.json`은 서버 키 이름만 허용)에 더해 `.codex/auth*`, `.codex/config.toml`의 자격 증명/헤더 영역, `.gemini/` 인증·설정 파일 등 모든 에이전트/클라이언트 비밀 설정 파일은 읽거나 인용하지 않는다.

### 3. 후속 안내 (Step 5, Step 7)
- `prompt-audit`을 함께 요청받지 않았다면 보고서에 "프롬프트·지침 텍스트 자체는 `prompt-audit` 스킬이 다룬다"고 명시한다.
- 원본의 `/claude-api build-eval` 같은 Claude Code 전용 슬래시 커맨드 대신, eval이 없을 때는 "실제 작업 20~30개 기반의 회귀 eval 구축을 선행할 것"으로 평문 안내한다.

## 결과물과 수정 원칙

- **기본 동작은 읽기 전용 제안**이다. 프로젝트 코드·테스트·모델 호출을 실행하지 않고, ① **감사 보고서**(Step 5: 가정, 요약, 그룹별 건수, 컴포넌트 인벤토리, 신뢰도순 항목 + `Assumption`/`Tuned for` 포함), ② **제안 diff**(Step 6: High/Medium 코드 액션만 포함, 각 hunk에 `mechanical`/`behavioral` 표시), ③ **측정·검증 계획**(Step 7)을 모두 작성하고 멈춘다.
- `effort`, `max_tokens`, 캡, 타임아웃, 예산, 압축 임계치 같은 측정 대상 값(class 3)은 원본 프라임 디렉티브의 세 가지 예외를 제외하면 새 숫자를 임의로 적지 않고 `measure`로 보고한다.
- 사용자가 명시적으로 적용을 요청하지 않는 한 파일을 직접 수정하지 않는다. 적용 요청 시에도 `flag`, Low 신뢰도, `measure` 항목은 자동 적용에서 제외한다.
