# data-collector

무신사 상품의 **좋아요 · 실시간 보는 사람 수 · 품절(옵션)** 을 모니터링해서 구글 시트에 기록하고 슬랙으로 알려 주는 저장소입니다.

- 운영 시트: `▶ 코드그라피 모니터링 운영` (ID는 저장소 변수 `OPERATING_SPREADSHEET_ID`)
- 모니터링 대상: 운영 시트 **상품등록** 탭에서 감시 ON인 상품 (+ 시즌설정 탭에서 ON인 시즌)

## 전체 흐름

```
[중앙 노트북 크롬 · Tampermonkey]  매시 00분/30분
   │  ① doGet  : 확인할 상품번호 목록 받기
   │  ② 무신사에서 보는 사람 수·옵션 재고 확인
   │  ③ doPost : 결과를 시트 '브라우저_수집' 탭에 저장
   ▼
[운영 시트 Apps Script "무신사 크롬 수집"]
   │  githubTick (5분마다 트리거) → 매시 07분/37분에 GitHub 실행 요청
   ▼
[GitHub Actions · viewer-monitor.yml → collect_viewers.js]
   │  좋아요는 직접 수집, 보는 사람 수·품절은 '브라우저_수집' 탭을 읽음
   │  → 시트 각 탭에 기록 → 슬랙 알림
   ▼
[슬랙]  보는 사람 수 채널 / 품절 채널
```

## 파일

| 파일 | 어디서 돌아가나 | 하는 일 |
|---|---|---|
| `.github/workflows/viewer-monitor.yml` | GitHub Actions | `collect_viewers.js` 실행 (수동/Apps Script 호출만, 자체 예약 없음) |
| `viewer-monitor/collect_viewers.js` | GitHub Actions | 좋아요 수집, 보는 사람 수·품절 기록, 슬랙 알림 |
| `viewer-monitor/browser-collector/musinsa-collector.user.js` | 중앙 노트북 크롬 (Tampermonkey) | 보는 사람 수·옵션 재고 수집 (원본 v1.0.1, 이것만 사용) |
| `viewer-monitor/browser-collector/apps-script.gs` | 운영 시트 Apps Script | doGet/doPost: 크롬 수집기와 시트 사이 창구 |
| `viewer-monitor/browser-collector/github_trigger.gs` | 운영 시트 Apps Script | githubTick: 30분마다 GitHub 실행 요청 |

### 파일별 자세히

- **viewer-monitor.yml**: Node 24 설치 → `npm install` → Playwright 크롬 설치 → `node collect_viewers.js`. 같은 그룹(`musinsa-integrated-monitor`)으로 묶여 두 실행이 겹치지 않고, 25분 넘으면 강제 종료.
- **collect_viewers.js**: 앞부분은 보는 사람 수·좋아요(`main`), 뒷부분은 품절 감시(`runStockMonitor`). 시트 탭이 없으면 자동으로 만듦. 알림 시간은 맨 위 `STOCK_SLACK_HOURS` 한 곳에서 관리.
- **package.json**: 필요한 패키지 2개 (`googleapis` 시트 읽기/쓰기, `playwright` 좋아요 수집용 브라우저).
- **musinsa-collector.user.js**: 중앙 노트북에 설치된 것과 같은 원본. 노트북을 바꾸거나 스크립트가 날아가면 이 파일로 다시 설치.
- **apps-script.gs**: 운영 시트 Apps Script의 `receiver.gs` 파일과 같은 내용 (백업).
- **github_trigger.gs**: 운영 시트 Apps Script의 `Code.gs` 파일과 같은 내용 (백업).

> Apps Script나 Tampermonkey 쪽 코드를 고치면 이 저장소의 백업 파일도 같이 바꿔 두세요.

### 시트 주요 탭 (코드가 자동으로 만들고 씀)

| 탭 | 내용 |
|---|---|
| 26FW | 시즌 상품별 현재 판매 상태·품절/판매중 옵션·좋아요·보는 사람 수 |
| 26FW_30분기록 | 30분마다 상품별 보는 사람 수·좋아요 한 줄씩 누적 (시즌마다 `XXFW_30분기록`, 옛 이름 `26FW좋아요_현황`) |
| 일별_판매조회 | 상품·날짜별 한 줄: 누적 구매/조회, 하루 판매/조회, 가격·딱지·리뷰·배송·카테고리 순위 (옛 이름 `누적_구매조회`) |
| 품절_알림기록 / 통합이력 | 변동 기록 |
| 브라우저_수집, 좋아요_현황, 품절_추적, 품절_상태저장, 품절_대기알림 | 코드 전용 (숨김). `좋아요_현황`은 Apps Script 수신 코드가 이름으로 읽으니 이름을 바꾸지 마세요 |

탭 설명 메모·숨김은 Apps Script `tab_guide.gs`의 `setupTabGuide()`로 정리합니다.

## 실행 주기

- 매시 **07분 / 37분**, 24시간 (Apps Script `githubTick`이 실행 요청)
- 모드
  - 평일 09:00~18:59 → `both` (보는 사람 수 + 품절)
  - 그 외(밤·새벽·주말) → `viewer` (보는 사람 수·좋아요만, 품절은 확인 안 함)
- GitHub 자체 예약(cron)은 자주 건너뛰어서 2026-12-08에 껐습니다.

## 슬랙 알림 규칙

**보는 사람 수 · 좋아요** (24시간)
- 보는 사람 50명 이상
- 좋아요 30분 사이 +10 이상 급등

**품절** (`STOCK_SLACK_HOURS`, collect_viewers.js 맨 위)
- 보내는 시간: 평일 09:00~12:00, 13:30~18:00 (주말 차단)
- **변동이 생겼을 때만 한 번** 보냄: 사이즈 품절 / 재입고 / 판매 재개 / 옵션 삭제 / 상품 삭제(2회 연속 확인 시)
- 같은 문제를 반복해서 다시 알리지는 않음 (일반 재알림 꺼짐)
- 시간 밖(점심, 18시대)에 생긴 변동은 `품절_대기알림` 탭에 모았다가 다음 허용 시간 첫 실행에 "🌙 알림 시간 외 변동"으로 한꺼번에 보냄
- 15시대: 아직 해결 안 된 상품을 상품당 하루 한 번 "🚨 15시 MD 최종 확인"으로 보냄

## 비밀값 · 설정 위치 (값은 여기 적지 않음)

| 이름 | 위치 |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON`, `SLACK_WEBHOOK_VIEWER`, `SLACK_WEBHOOK_STOCK` | GitHub → Settings → Secrets and variables → Actions → Secrets |
| `OPERATING_SPREADSHEET_ID`, `TEST_SPREADSHEET_ID` | 같은 화면 → Variables |
| `SHARED_KEY` (크롬 수집기 비밀 키), `GITHUB_TOKEN` (실행 요청용) | 운영 시트 Apps Script → 프로젝트 설정 → 스크립트 속성 |
| 웹앱 주소 + 비밀 키 | 중앙 노트북 Tampermonkey 메뉴 [설정 다시 입력] |

## 시트를 옮기거나 복사할 때

- **폴더만 이동**: 시트 ID가 그대로라 바꿀 것 없음
- **새 파일/사본**: ID가 바뀜 →
  1. GitHub 변수 `OPERATING_SPREADSHEET_ID` 변경
  2. 새 시트를 서비스 계정 이메일에 편집자로 공유
  3. 새 시트 Apps Script에 `apps-script.gs` + `github_trigger.gs` 넣고, 스크립트 속성(`SHARED_KEY`, `GITHUB_TOKEN`) 다시 입력, 웹앱 새로 배포, `installGithubTrigger` 실행
  4. 중앙 노트북 Tampermonkey에서 새 웹앱 주소·키 입력
  5. 옛 시트의 githubTick 트리거 삭제 (두 군데서 실행되지 않게)
- `collect_viewers.js` 안에 하드코딩된 값: 원본 상품 시트 `SOURCE_SHEET_ID`, 시즌(26FW) 설정 → 시즌이 바뀌면 함께 수정

## 문제 생겼을 때

- 보는 사람 수가 빈칸 / 품절 "조회 실패" → 중앙 노트북 크롬이 꺼졌거나 Tampermonkey가 멈춤 ('브라우저_수집' 탭 수집 시각 확인)
- 슬랙이 안 옴 → Actions 탭에서 최근 실행이 30분마다 있는지 확인 → 없으면 Apps Script 트리거·실행 기록 확인
- 슬랙 메시지 맨 아래에 어떤 워크플로·모드가 보냈는지 찍혀 있음

## 정리 기록

- 2026-12-07 `rank-monitor-daily.yml`(랭킹 다운로드) 삭제
- 2026-12-08 GitHub 자체 예약 제거, Apps Script 트리거로 전환
- 2026-12-08 옛 시스템(옛 시트 + `Stockout-Check` 저장소 10분 품절 체크) 중지
