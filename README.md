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
| `viewer-monitor/browser-collector/musinsa-collector.user.js` | 중앙 노트북 크롬 (Tampermonkey) | 보는 사람 수·옵션 재고·상세(가격·딱지·분류·브랜드)·누적 구매/조회 수집 (v1.3.1, 이것만 사용. 업데이트는 '업데이트'로 — 삭제 후 재설치하면 설정이 지워짐) |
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

### 파일 위치 (공유 드라이브 콘크리트웍스2 > 코드그라피 > 코드그라피_온라인 > ※ 자동화 > 무신사)

- `▶ 코드그라피 모니터링 운영`: 본 시트 (상품코드 입력·보기용)
- `수집원본/수집원본_26FW`: 시즌별 전체 기록 원본. 새 시즌이 생기면 `수집원본_27SS`처럼 **코드가 자동으로 만듦** (서비스 계정이 수집원본 폴더 '참여자'). 처음 만들 때 본 시트 기록을 통째로 복사하고, 이후 매 회차 본 시트와 같이 씀. 폴더는 `RAW_FOLDER_ID`(코드 기본값)로 지정.

### 시트 탭

| 탭 | 누가 | 내용 |
|---|---|---|
| 상품등록 / 시즌설정 | 사람 | 우리 상품·시즌 ON/OFF. 상품등록 D열 = 슬랙 알림 ON/OFF (기록은 항상) |
| 경쟁상품 | 사람 | 타사 상품코드·시즌만 넣으면 브랜드·상품명·시작일 자동. E열 = 비교할 우리 상품코드. 알림 없음 |
| 경쟁_비교 | 자동 | 타사 상품과 비교 대상 우리 상품을 묶어 보는 사람·좋아요·판매·가격·행사·순위 비교 (30분마다 새로 씀) |
| 26FW | 자동 | 시즌 상품별 현재 판매 상태·품절/판매중 옵션·좋아요·보는 사람 수 |
| 26FW_30분기록 | 자동 | 30분마다 상품별 한 줄, A~AF 32칸 (민혁님 수집 항목 전부 + 구분 코드그라피/타사브랜드 + 대/중/소분류·브랜드 + 구매 증가(직전 대비)). 시즌마다 `XXFW_30분기록` |
| 일별_판매조회 | 자동 | 상품·날짜별 한 줄, A~AG 33칸: 하루 판매/조회, 가격·딱지·리뷰·배송·카테고리 순위·행사·분류, 보는 사람 최대·하루 끝 좋아요·품절 칸 수/잰 칸 수 |
| 행사 체크 | 자동 | 무신사 행사 딱지(색 있는 딱지)가 붙은/사라진 시각 + 사유 메모 (옛 이름 `우리행사`) |
| 품절_알림기록 / 통합이력 | 자동 | 변동 기록 |
| 탭_안내 | 자동 | 탭 설명 (코드가 매 회차 새로 씀) |
| 브라우저_수집, 좋아요_현황, 딱지_목록, 품절_추적, 품절_상태저장, 품절_대기알림 | 코드 전용 (숨김) | `좋아요_현황`은 Apps Script 수신 코드가 이름으로 읽으니 이름을 바꾸지 마세요 |

## 실행 주기

- 매시 **07분 / 37분**, 24시간 (Apps Script `githubTick`이 실행 요청)
- 모드
  - 평일 09:00~18:59 → `both` (보는 사람 수 + 품절)
  - 그 외(밤·새벽·주말) → `viewer` (보는 사람 수·좋아요만, 품절은 확인 안 함)
- GitHub 자체 예약(cron)은 자주 건너뛰어서 2026-12-08에 껐습니다.

## 슬랙 알림 규칙

**보는 사람 수 · 좋아요 · 판매** (24시간, 코드그라피 상품 중 상품등록 D열 ON만)
- 보는 사람 50명 이상
- 좋아요 30분 사이 +10 이상 급등
- 🛒 판매 급등: 30분 사이 누적 구매 +50개 이상 (`SALES_SPIKE_THRESHOLD`) — 30분/오늘 판매·가격·행사·순위를 같이 표시, 0개는 표시 안 함
- 🔎 확인 요청: 새 무신사 딱지 등 자동 판단을 확인해야 할 때 다른 알림에 한 번 붙음 (이것만으로는 안 보냄)

**품절** (`STOCK_SLACK_HOURS`, collect_viewers.js 맨 위)
- 보내는 시간: 평일 09:00~12:00, 13:30~18:00 (주말 차단)
- **변동이 생겼을 때만 한 번** 보냄: 사이즈 품절 / 재입고 / 판매 재개 / 옵션 삭제 / 상품 삭제(2회 연속 확인 시)
- 같은 문제를 반복해서 다시 알리지는 않음 (일반 재알림 꺼짐)
- 시간 밖(점심, 18시대)에 생긴 변동은 `품절_대기알림` 탭에 모았다가 다음 허용 시간 첫 실행에 "🌙 알림 시간 외 변동"으로 한꺼번에 보냄
- 15시대: 아직 해결 안 된 상품을 상품당 하루 한 번 "🚨 15시 MD 최종 확인"으로 보냄
- ⏳ 품절임박: 무신사 품절임박 표시가 새로 뜨면 한 번 (품절과 같은 시간대만)
- 타사브랜드 상품은 기록만, 알림 없음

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
- 2026-12-09 민혁님 수집 항목 전부 추가, 경쟁상품·행사 체크·경쟁_비교 탭, 판매 급등·품절임박 알림, 본 시트를 공유 드라이브 무신사 폴더로 이동, 시즌별 수집원본 파일 자동 생성(기존 기록 34,647줄 복사·검수 차이 0)
