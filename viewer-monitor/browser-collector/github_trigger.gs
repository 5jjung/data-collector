/**
 * ============================================================
 * GitHub 액션 30분 실행기 (구글 시트 Apps Script에 "새 파일"로 추가)
 * ============================================================
 * 왜 필요한가?
 *   GitHub 예약 실행(cron)은 바쁠 때 자주 건너뛰어서, 30분마다로 설정해도
 *   실제로는 하루 3~5번만 돌았습니다(2026-12 실행 기록 확인).
 *   구글 시트의 시간 트리거는 거의 빠지지 않으므로, 여기서 GitHub 액션을 직접 실행시킵니다.
 *
 * 하는 일:
 *   5분마다 깨어나서, 지금이 매시 07~11분 또는 37~41분이고
 *   이번 30분 칸에 아직 실행 요청을 안 했으면 GitHub 액션을 1번 실행시킵니다.
 *   (크롬 수집기가 00분/30분에 '브라우저_수집'을 채운 뒤 7분쯤 지나서 읽도록 예전 시간 그대로)
 *
 *   실행 모드 (예전 GitHub 예약과 같은 규칙, 한국시간):
 *     평일 09:00~18:59 → both  (보는 사람 수 + 품절)
 *     그 외(밤·새벽·주말) → viewer (보는 사람 수만)
 *   품절 슬랙을 실제로 보낼지(점심·퇴근 후 차단)는 collect_viewers.js가 다시 거릅니다.
 *
 * 처음 한 번 설정:
 *   1) [프로젝트 설정(톱니바퀴)] → [스크립트 속성] → 속성 추가
 *        이름: GITHUB_TOKEN   값: GitHub에서 만든 토큰 (github_pat_ 로 시작)
 *   2) 위쪽 함수 선택 칸에서 installGithubTrigger 선택 → ▶실행 → 권한 허용
 *   3) testGithubDispatch 를 한 번 실행 → 실행 로그에 "실행 요청 성공" 이 나오면 끝
 *
 * 그만두려면: removeGithubTrigger 실행
 * 비밀: 토큰은 코드에 적지 않고 스크립트 속성에만 둡니다.
 * ============================================================
 */

const GH_OWNER = '5jjung';
const GH_REPO = 'data-collector';
const GH_WORKFLOW = 'viewer-monitor.yml';
const GH_BRANCH = 'main';
const GH_RUN_MINUTES = [7, 37]; // 매시 이 분부터
const GH_WINDOW_MIN = 5;        // 이 분 안에 한 번 (5분 트리거가 조금 늦어도 잡히게)
const NIGHT_HOURLY = false;     // true: 평일 09~18시 외(밤·주말)는 매시 07분에만 (무료 실행 시간 절약) / false: 항상 30분마다

// 5분마다 트리거가 부르는 함수
function githubTick() {
  const now = new Date();
  const kst = kstNow_(now);
  const inWindow = GH_RUN_MINUTES.some((m) => kst.minute >= m && kst.minute < m + GH_WINDOW_MIN);
  if (!inWindow) return;

  // 이번 30분 칸에 이미 요청했으면 건너뜀
  const slot = Math.floor(now.getTime() / (30 * 60 * 1000));
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('GH_LAST_SLOT') === String(slot)) return;

  const mode = modeFor_(kst);
  // GitHub 무료 시간 절약: 밤·주말(viewer 모드)은 1시간에 한 번(07분)만
  if (NIGHT_HOURLY && mode === 'viewer' && kst.minute >= 30) return;
  const ok = dispatch_(mode);
  if (ok) props.setProperty('GH_LAST_SLOT', String(slot));
}

// 수동 테스트: 시간과 상관없이 지금 한 번 실행 요청
function testGithubDispatch() {
  const mode = modeFor_(kstNow_(new Date()));
  dispatch_(mode);
}

// 트리거 설치 (여러 번 실행해도 하나만 남음)
function installGithubTrigger() {
  removeGithubTrigger();
  ScriptApp.newTrigger('githubTick').timeBased().everyMinutes(5).create();
  Logger.log('5분 트리거 설치 완료 → 매시 07분·37분쯤 GitHub 액션이 실행됩니다.');
}

function removeGithubTrigger() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'githubTick')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

// ===== 도우미 =====

function dispatch_(mode) {
  const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) {
    Logger.log('GITHUB_TOKEN 스크립트 속성이 없어요. 프로젝트 설정 → 스크립트 속성에 넣어 주세요.');
    return false;
  }
  const url = 'https://api.github.com/repos/' + GH_OWNER + '/' + GH_REPO +
    '/actions/workflows/' + GH_WORKFLOW + '/dispatches';
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    payload: JSON.stringify({ ref: GH_BRANCH, inputs: { mode: mode } }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code === 204) {
    Logger.log('실행 요청 성공 (mode=' + mode + ')');
    return true;
  }
  // 401: 토큰 틀림/만료, 403: 토큰 권한 부족(Actions 쓰기), 404: 저장소·파일 이름 또는 토큰 접근 범위
  Logger.log('실행 요청 실패 ' + code + ': ' + res.getContentText().slice(0, 300));
  return false;
}

function kstNow_(date) {
  const s = Utilities.formatDate(date, 'Asia/Seoul', 'u HH mm'); // u: 1=월 … 7=일
  const p = s.split(' ').map(Number);
  return { weekday: p[0], hour: p[1], minute: p[2] };
}

function modeFor_(kst) {
  const weekday = kst.weekday >= 1 && kst.weekday <= 5;
  return weekday && kst.hour >= 9 && kst.hour <= 18 ? 'both' : 'viewer';
}
