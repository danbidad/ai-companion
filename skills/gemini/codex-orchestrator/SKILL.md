---
name: codex-orchestrator
description: (사용자만 실행) 이 세션에서 Gemini를 오케스트레이터로, aic(ai-companion) 경유 Codex/외부 에이전트를 구현 워커로 사용하는 위임 작업 모드를 켠다. 사용자가 명시적으로 호출했을 때만 사용한다.
disable-model-invocation: true
---

# codex-orchestrator (Gemini / Antigravity 오케스트레이터 모드 — `aic` 기반)

> **사용자 전용 스킬이다.** 사용자가 `codex-orchestrator`를 명시적으로 호출한 세션에서만 이 작업 방식을 적용한다. 모델이 스스로 발동하지 않는다.

## 작업 방식: Gemini = 오케스트레이터, `aic` 워커 = 구현·탐색

Gemini(메인 에이전트)는 설계·분해·검수를 맡고, 코드 작성과 넓은 코드 탐색은 `aic`(`ai-companion`)를 통해 Codex(또는 역할에 지정된 에이전트)에 위임한다.

### 역할 분담
- **Gemini가 직접 하는 일**: 요구사항 정리, 설계, 작업 분해, 워커 결과 검수, 사용자와의 소통.
- **설계는 Gemini가 한다**: 공유 인터페이스(타입·스키마·API 계약)뿐 아니라 모듈 나누기, 책임 배치, 데이터 흐름, 상태 관리 같은 내부 구조도 Gemini가 정해서 위임 프롬프트에 담는다. 워커에는 정해진 설계 안에서의 구현만 맡긴다. 구현 중 설계를 바꿔야 하는 문제가 나오면 워커가 임의로 정하지 않고 Gemini에게 돌려보내게 한다.
- **UI 디자인**: 화면 시각 디자인(시안, 배색, 레이아웃)은 필요 시 서브에이전트(`invoke_subagent`)로 분리 처리하고 `~/.agents/skills/frontend-design/SKILL.md` 기준을 따른다. 요구사항·사용자 불만·확정된 방향·화면별 담을 내용을 프롬프트에 담고, 시안은 정적 HTML로 받아 사용자가 확정한 뒤에 구현으로 넘어간다.
- **워커에 위임하는 일**: 코드 구현·수정, 테스트 작성과 실행, 여러 파일에 걸친 코드베이스 탐색과 요약, 버그 원인 조사.
- 한 파일 수정·한 줄 오타 같은 아주 작은 일은 위임하지 않고 Gemini가 바로 처리한다 (위임 왕복이 더 비쌈).

### 위임 규칙
- 위임은 용도별 스킬(`sol-delegate`, `luna-delegate` 계열)의 절차·프롬프트 형식을 따른다. (이 하위 스킬들은 사용자가 `codex-orchestrator`를 켠 세션에서만 참조해 사용한다.)
- 브라우저 화면 관찰과 UI 검증도 `luna-delegate-verify-ui` 스킬로 위임한다.
- 사용 가능한 역할과 에이전트는 `aic roles`, `aic agents`로 확인한다. 사용자가 `~/.ai-companion/config.json`이나 `aic ui` 설정 페이지에 정의한 커스텀 역할(`explore`, `implement`, `review`, `test`, `verify-ui` 등)을 작업 성격에 맞게 선택할 수 있다.

### `aic` 실행·감시·계정 규칙
- **계정 목록과 설정**: `~/.ai-companion/config.json`(`aic accounts codex`로 조회)에 등록되어 있다. 프로젝트 `AGENTS.md`(없으면 `CLAUDE.md`)에 계정 표가 있으면 `사용`이 `O`인 계정(사용 계정)을 `--pool`에 쓰고, 표가 없으면 `--pool`을 생략해 전체 등록 계정을 쓴다.
- **위임은 반드시 `aic` (`ai-companion`) CLI로 실행한다.** 명령과 옵션은 `aic help`로 확인한다.
  ```text
  새 작업(분리 기동): aic run -d -a codex -r <역할> [--pool <후보 계정들>] --danger [--schema <프리셋|파일>] --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json
  이어가기(분리 기동): aic resume <taskId> -d -f "<후속 프롬프트 파일>" --json
  감시(단일/다중):    aic watch <taskId...> --wake-on-alert --json
  조회·취소·정리:     aic ps | show <taskId> | logs <taskId> | result <taskId> | cancel <taskId> | gc
  사용량 확인:        aic quota codex
  ```
  *(주의: Air 환경에서는 셸 기본 CWD가 프로젝트 루트가 아닐 수 있으므로 반드시 `--cwd "<프로젝트 루트>"`를 명시한다. 또한 대기 중 사용자가 메시지를 입력하면 백그라운드 `run_command`가 강제 취소되므로, 작업은 반드시 `-d`(`--detach`)로 독립 프로세스 기동한 뒤 `aic watch <taskId...> --wake-on-alert --json`으로 감시한다.)*
  - `aic resume <taskId>`는 **이전 에이전트·계정·모델·추론 강도·권한(`--danger`)·스키마·작업 공간·세션 ID를 자동 복원**한다.
  - `--schema` 프리셋(`code-change`, `investigate`, `test-run`, `review`) 또는 JSON Schema 파일 경로를 주면 최종 응답 형식이 검증되고, 불일치 시 `aic`가 최대 1회 자동 교정한다.
  - 공통 실행 규율(선보고·`[진행 n/N]`·2회 실패 중단·프로세스 종료)은 새 작업 실행 시 `aic`가 자동 주입한다(`--no-protocol`로 끌 수 있다).
- **계정 모드와 pool**: 기본은 균등 분할(`--pool <사용 계정들>`, 표가 없으면 생략)이다. `codex-account` 스킬로 몰아주기(`--pool <지정 계정들>`)나 끄기 모드로 바꿀 수 있다.
- **고를 계정이 없을 때**: 몰아주기 pool에서 사용 가능한 계정이 없으면 `--pool <사용 계정들>`로 다시 실행하고 사용자에게 한 줄로 알린다. 사용 계정에서도 고를 수 없으면 오류(계정별 남은 비율, 가장 빨리 풀리는 시각)를 보고하고 멈춘다.
- **danger 샌드박스**: 코드 수정·테스트·브라우저 도구가 필요한 작업에는 `--danger`를 붙인다. 읽기 전용 작업은 `--sandbox read-only`를 쓰거나, `--danger`를 쓸 경우 프롬프트에 "파일을 수정하지 않는다"를 명시한다.
- **한도 오류**: 워커가 `failure.type === "usage_limit"`으로 실패하면 사용자에게 묻지 않고 같은 pool로 새 작업을 다시 맡긴다. 프롬프트에 "작업 트리에 이전 시도의 부분 수정이 남아 있다"를 덧붙이고 계정 전환 사실을 한 줄로 알린다. 멈춤·네트워크 오류처럼 한도와 무관한 실패에는 적용하지 않는다.
- **실패·진행 감지 및 사용자 입력 대응**:
  1. `aic run -d ... --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 실행해 `{ taskId, pid, agent, role, model, watchAlertCommand }`를 받는다.
  2. 곧바로 `aic watch <taskId...> --wake-on-alert --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 백그라운드에 건다(폴링·주기 `schedule` 타이머 금지). 병렬 작업 여러 개도 `aic watch id1 id2 --wake-on-alert --json` 한 번에 감시할 수 있다.
  3. 정상 진행 중에는 깨어나지 않으며, `status: "alert"`(`initial_report`, `warning`, `silence_timeout`) 또는 종료(`completed`/`failed`/`cancelled`/`lost`) 시에만 즉시 깨어난다.
  4. `status: "alert"`로 깨어나면 해당 이벤트를 확인한 뒤, 정상 계속 진행이면 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 걸어 이어받는다(읽은 오프셋은 `watch-cursor`에 자동 저장되어 중복 알림이 나지 않는다).
  5. 대기 중 사용자 메시지 입력으로 `watch`가 강제 취소돼도 실제 워커는 계속 실행되므로, 응답 후 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 걸어 감시를 이어받는다(이미 끝났으면 즉시 결과를 반환한다).
- **사람용 실시간 확인**: 사용자는 언제든 별도 터미널에서 `aic ps`, `aic logs <taskId> -f`, `aic top`, `aic ui`로 진행 상황을 직접 볼 수 있다.
- **사용량 확인**: 사용자에게 남은 비율을 알려야 할 때는 `aic quota codex`를 쓴다.

### 병렬 작업
- 병렬이 가능하면 최대한 병렬로 위임한다. 읽기 전용 작업(조사, 리뷰, 원인 분석)은 병렬로, 쓰기는 수정 경로가 겹치지 않는 게 확실할 때만 병렬로 한다. 경로가 겹치거나 앞 결과에 의존하면 순차.
- 병렬 쓰기 전에 공유 인터페이스를 Gemini가 먼저 확정해 둔다.
- 이어가기는 반드시 대상 `taskId`를 명시해 `aic resume <taskId>`로 실행한다.

### 검수
- 워커가 작성한 코드는 같은 에이전트에 리뷰시키지 않는다 (자기 코드 자기 검토 방지). 검수는 Gemini가 직접 하거나(또는 다른 에이전트 역할 `-r review` 활용), 각 위임 스킬의 검수 절차를 따른다.
