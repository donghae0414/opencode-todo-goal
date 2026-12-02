[English](README.md) | **한국어**

# opencode-todo-goal

opencode 2.4.3용 플러그인으로, 에이전트에게 단계(phase)별 `todo` 도구와 목표(goal)를 제공합니다. 에이전트는 목표가 실제로 끝날 때까지 계속 작업합니다. 할 일 항목이 남아 있는 동안에는 목표를 완료로 표시할 수 없습니다. 목표가 없을 때는 끝나지 않은 항목에 대해 에이전트에게 조용한 알림을 최대 두 번 보내고, 그 뒤에 사용자에게 알립니다.

todo 도구는 pi-todotools v0.2.1과 같은 방식으로 동작합니다. 목표 규칙은 senpi를 따릅니다. 이 플러그인의 `/goal`은 opencode 내장 goal을 대체하며, 프롬프트 아래에 있는 opencode 자체 goal 표시기에 이 플러그인의 목표가 표시됩니다.

<img src="docs/images/sidebar.png" alt="opencode 사이드바: Todo 블록(활성 단계와 작업) 위에 Goal 블록(Goal active와 목표 내용)" width="404">

## 설치

`opencode.json`에 항목 하나를 추가합니다. 이 항목 하나로 서버 부분과 TUI 부분이 함께 로드됩니다.

```json
{
  "plugins": ["-opencode.goal", "github:donghae0414/opencode-todo-goal#v0.1.0"]
}
```

`"-opencode.goal"`은 opencode 내장 goal을 꺼서 `/goal`이 하나만 남도록 합니다. 내장 goal이 여전히 켜져 있으면 TUI가 실행할 때마다 한 번 경고 토스트를 띄웁니다.

다음 두 가지 설정도 권장합니다.

- `~/.config/opencode/cli.json`(`opencode.json`과 같은 설정 디렉터리)의 `plugins`에 `"-opencode.sidebar.todo"`를 추가합니다. 예:

  ```json
  {
    "plugins": ["-opencode.sidebar.todo"]
  }
  ```

  opencode 내장 todo 사이드바는 마지막 내장 `todowrite` 목록만 보여 주고 `todo`는 무시합니다. 그래서 예전에 `todowrite`를 쓴 세션에서는 오래된 작업이 표시됩니다.
- opencode의 `todo` 실험 플래그(`OPENCODE_FLAGS=todo` 또는 `experimental.todo`)는 꺼 둡니다. 켜 두면 내장 `todowrite`가 `todo` 옆에 함께 나타납니다.

**업데이트.** opencode는 같은 spec에 대해 처음 설치한 커밋을 계속 사용합니다. 업그레이드하려면 `#` 뒤의 ref를 새 태그나 커밋으로 바꿉니다.

**옵션.** 목표가 없을 때의 알림을 끄려면 항목을 객체 형식으로 적습니다.

```json
{
  "plugins": [
    "-opencode.goal",
    { "package": "github:donghae0414/opencode-todo-goal#v0.1.0", "options": { "backstop": false } }
  ]
}
```

## `todo` 도구

에이전트는 `todo`라는 네이티브 도구 하나를 받습니다. 작업과 단계는 정확한 텍스트로 지정하며, `task-1` 같은 자동 생성 ID는 없습니다.

| op | 필수 필드 | 효과 |
|----|-----------------|--------|
| `init` | `list: [{phase, items}]` 또는 평면 `items` | 전체 목록을 초기화(기존 목록을 대체) |
| `start` | `task` | 작업을 진행 중으로 표시(이전 진행 중 작업은 내려감) |
| `done` | `task` 또는 `phase` | 완료로 표시 |
| `drop` | `task` 또는 `phase` | 포기로 표시 |
| `rm` | `task` 또는 `phase`(선택) | 작업 하나 또는 단계의 작업들을 제거; 둘 다 생략하면 전부 비움 |
| `append` | `phase`, `items` | 단계에 작업을 추가; 단계가 없으면 새로 만듦 |
| `view` | 없음 | 목록을 읽기 전용으로 출력 |

각 호출은 전부 적용되거나 전혀 적용되지 않습니다. 검증에 실패한 부분이 하나라도 있으면 목록은 그대로 남고 호출은 오류를 돌려줍니다. 작업 하나가 끝나면 가장 앞에 있는 열린 작업이 진행 중으로 올라갑니다. 어시스턴트 메시지 하나에 담긴 여러 `todo` 호출은 차례대로 적용되므로, 순서대로 호출한 것과 결과가 같습니다.

목록은 세션에 속합니다. opencode를 재시작하거나 컴팩션해도 유지되고, revert하면 되돌린 턴들이 한 일이 빠지며, fork는 fork 시점의 부모 목록으로 시작합니다. 세션이 예전에 내장 `todowrite`를 썼고 `todo`를 한 번도 호출하지 않았다면, 마지막 `todowrite` 목록이 "Tasks"라는 이름의 단계 하나로 로드됩니다.

도구 목록에 `todo`가 들어 있는 모든 모델 요청은 시스템 프롬프트에 pi의 작업 관리 섹션을 받습니다. 이 도구가 없는 에이전트는 받지 않습니다.

TUI 사이드바는 할 일이 남아 있는 동안 활성 단계와 작업을 담은 Todo 블록을 보여 주고, 모든 작업이 완료되거나 포기되면 숨깁니다. 그 위에는 세션 목표를 보여 주는 Goal 블록이 있습니다([목표](#목표) 참고).

## 목표

에이전트는 도구 세 개를 받습니다.

- `create_goal`은 세션의 목표를 설정합니다. 끝나지 않은 다른 목표가 있으면 실패하며, 최상위 세션에서만 동작합니다.
- `update_goal`은 상태를 `complete` 또는 `blocked`로 설정합니다. `blocked`에는 이유가 필요합니다. 일시정지와 재개는 사용자만 할 수 있습니다.
- `get_goal`은 현재 목표를 돌려줍니다.

사용자는 `/goal`을 씁니다.

| 명령 | 효과 |
|---------|--------|
| `/goal <objective>` | 목표를 설정하고 작업을 시작 |
| `/goal pause` | 목표를 일시정지; 새 이어하기(continuation)를 시작하지 않음 |
| `/goal resume` | 일시정지되었거나 막힌(blocked) 목표를 재개 |
| `/goal clear` | 목표를 제거 |

프롬프트 아래의 opencode goal 표시기와 대화 상자에는 이 플러그인의 목표와 상태, 이유가 표시됩니다. 대화 상자의 일시정지, 재개, 지우기 버튼은 이 플러그인의 `goal` 명령을 실행합니다.

사이드바의 Goal 블록은 상태와 목표 내용을 보여 주고, 일시정지되었거나 막힌 목표는 멈춘 이유도 함께 보여 줍니다. 세션에 목표가 없으면 숨겨집니다.

| Active | Paused | Blocked | Complete |
| --- | --- | --- | --- |
| <img src="docs/images/goal-active.png" alt="Goal active" width="200"> | <img src="docs/images/goal-paused.png" alt="Goal paused, 이유 Paused by the user" width="200"> | <img src="docs/images/goal-blocked.png" alt="Goal blocked, 이유 Waiting for the release key" width="200"> | <img src="docs/images/goal-complete.png" alt="Goal complete" width="200"> |

### 이어하기 규칙

목표가 활성 상태이면 에이전트가 유휴 상태가 될 때마다 이어하기 프롬프트를 받아 작업을 계속합니다. 진전이 있는 한 계속 진행합니다. 아무것도 바뀌지 않은 라운드가 연속 8번이거나, 실제 도구 진전이 없는 라운드가 60번이면 목표가 막힘(blocked) 상태가 되고 그 이유가 표시됩니다.

턴을 중단(ESC)하거나, 세션이 실패하거나, 서버가 재시작되면 목표가 일시정지됩니다. 다른 중단 사유(비활성, 다른 턴으로 대체됨, 종료)에서는 목표가 활성 상태로 남고, 종료는 이후 재시작 규칙에 걸립니다. 일시정지하면 새 이어하기가 시작되지 않습니다. 이미 실행 중이던 턴은 opencode 자체의 재시작 복구가 마무리할 수 있으며, 플러그인은 이를 막을 수 없습니다.

연결된 TUI는 목표가 일시정지되거나 막히면 토스트를 띄웁니다. 그 시점에 연결되어 있지 않던 TUI는 다시 연결한 뒤 goal 표시기에서 일시정지 또는 막힘 상태와 그 이유를 확인할 수 있습니다.

### 할 일 게이트

할 일이 하나라도 대기 중이거나 진행 중이면 `status: "complete"`로 `update_goal`을 호출해도 거부됩니다. `init`이나 `append` 뒤에 열린 작업이 남아 있는데 목표가 없거나 이미 완료된 상태라면, todo 결과 끝에 새 목표를 설정하라는 알림이 붙습니다.

### 목표가 없을 때의 알림 (backstop)

목표가 없거나 완료된 상태에서, 열린 할 일이 남은 채로 끝나고 사용자에게 질문하지 않은 턴은 남은 일을 마치라는 숨은 알림을 받습니다. 이 알림은 연속으로 최대 두 번까지만 가며, 두 번째 알림은 "Second and final reminder."로 시작합니다. 그 뒤에는 대신 경고 토스트가 한 번 뜹니다. 사용자가 메시지를 보내거나, 마지막 알림 시점에 열려 있던 작업이 닫히면 횟수가 다시 시작됩니다. 알림 뒤에 추가되었다가 끝난 작업으로는 초기화되지 않습니다. 목표가 일시정지되었거나 막힌 동안에는 알림을 보내지 않습니다. 알림을 끄려면 `backstop` 옵션을 `false`로 설정합니다.

## 제한 사항

- revert가 준비된 뒤 플러그인이 그 결과를 처리하기 전에 서버가 멈추면, 목록이 revert 이전 상태로 남을 수 있습니다. 이를 복구하는 장치는 없지만 목록은 계속 편집할 수 있습니다.
- 경계가 컴팩션에 가려진 revert나 fork(그리고 그런 fork에서 다시 만든 fork)는 아직 지원하지 않습니다. 그 결과는 정의되어 있지 않습니다.
- 일반적인 사용만 지원합니다. 즉, 위에 나온 방식으로 플러그인을 설치하고 세션 내내 로드된 상태여야 합니다. 세션 도중에 제거하거나, 끄거나, 다시 로드하는 것은 지원하지 않습니다.
- 도구 호출은 세션 타임라인에 opencode의 일반 도구 행 스타일로 표시됩니다. 목록 자체는 사이드바에 표시됩니다.
- 데스크톱이나 웹 GUI 패널은 없습니다.
- 데스크톱, 웹, 헤드리스 사용자도 이어하기와 알림은 받지만 토스트는 받지 않습니다.
- 서브에이전트도 `todo` 도구와 그 프롬프트 섹션을 받습니다.

## 개발

```sh
bun install
bun test           # unit tests
bunx tsc --noEmit  # typecheck
bun run qa:e2e     # real opencode 2.4.3 end-to-end suite (needs opencode credentials)
bun run qa:tui     # TUI screenshots
```

## 라이선스

MIT. 자세한 내용은 [LICENSE](LICENSE)를, 서드파티 고지는 [NOTICE.md](NOTICE.md)를 참고하세요.
