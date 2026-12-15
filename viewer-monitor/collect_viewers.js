// viewer-monitor/collect_viewers.js
// GitHub Actions 자동 실행용. 로컬 credentials.json 대신
// 환경변수(GitHub Secrets)로 인증정보를 받습니다.
//
// 필요한 환경변수:
//   GOOGLE_SERVICE_ACCOUNT_JSON  -> 서비스계정 키 파일 내용 전체(JSON 텍스트)
//   VIEWER_SPREADSHEET_ID        -> 이 모니터링 전용 새 스프레드시트 ID
//   SLACK_WEBHOOK_URL            -> 좋아요/시청자 슬랙 채널 (없으면 알림만 건너뜀)
//   SLACK_WEBHOOK_STOCK          -> 품절 슬랙 채널
//   MONITOR_MODE                 -> viewer(좋아요·시청자만) / stock(품절만) / both(둘 다)
//
// 테스트 전용 환경변수 (운영 워크플로에는 넣지 않습니다):
//   DRY_RUN=1    -> 슬랙을 실제로 보내지 않고 "보냈을 메시지"를 로그에만 출력
//   TEST_NOW=2026-10-24T15:00  -> 한국시간을 이 시각으로 가정 (DRY_RUN=1일 때만 동작)
//
// ★ 이번 수정 위치는 파일에서 "[수정" 으로 검색하면 모두 찾을 수 있습니다.
//
// ★ [수정16-브라우저수집] 2026-11-18
//   무신사 상품 상세 서버(goods-detail)가 프로그램 요청을 403으로 막아서,
//   보는 사람 수·품절 정보는 사용자 크롬의 수집 스크립트(Tampermonkey)가 확인해
//   시트의 '브라우저_수집' 탭에 적고, 이 코드는 그 탭을 읽어서 기존 탭들에 기록합니다.
//   좋아요(like API)와 상품 목록은 예전처럼 이 코드가 직접 수집합니다.

const { chromium } = require('playwright');
const { google } = require('googleapis');

// ─────────────────────────────────────────────────────────
// [수정1] 품절 알림 "보내도 되는 시간"을 한 곳에서만 정합니다.
//   - 좋아요 쪽(리스팅 이탈 알림)과 품절 쪽(옵션 감시) 둘 다 이 함수를 씁니다.
//   - 시간을 바꾸고 싶으면 STOCK_SLACK_HOURS 숫자만 고치면 됩니다.
//   - 토/일은 무조건 막습니다. (15시 긴급 알림도 여기서 같이 막힘)
// ─────────────────────────────────────────────────────────
const STOCK_SLACK_HOURS = Object.freeze({
  start: 9 * 60,             // 09:00 부터
  end: 18 * 60,              // 18:00 전까지
  lunchStart: 12 * 60,       // 12:00 부터
  lunchEnd: 13 * 60 + 30,    // 13:30 전까지는 점심시간 → 막음
  weekendDays: ['Sat', 'Sun'],
});

const DRY_RUN = process.env.DRY_RUN === '1';
// 테스트 시각 흉내내기: 실수로 운영에서 켜지지 않게 DRY_RUN일 때만 허용
const TEST_NOW_TEXT = (process.env.TEST_NOW || '').trim(); // 앞뒤 빈칸 제거 (복사·붙여넣기할 때 빈칸이 같이 들어가는 경우 대비)
const TEST_NOW = DRY_RUN && TEST_NOW_TEXT ? new Date(`${TEST_NOW_TEXT}:00+09:00`) : null;
if (TEST_NOW && isNaN(TEST_NOW)) throw new Error(`TEST_NOW 형식 오류: "${TEST_NOW_TEXT}" (예: 2026-10-24T15:00)`);
// 코드 전체에서 "지금"은 이 함수로만 구합니다.
function currentTime() { return TEST_NOW ? new Date(TEST_NOW) : new Date(); }

// 한국시간 요일/시/분 꺼내기
function kstClock(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { weekday: get('weekday'), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

// true = 지금 품절 슬랙을 보내도 됨 / false = 보내면 안 됨
function isStockSlackTime(date = currentTime()) {
  const { weekday, minutes } = kstClock(date);
  const h = STOCK_SLACK_HOURS;
  if (h.weekendDays.includes(weekday)) return false;
  if (minutes < h.start || minutes >= h.end) return false;
  if (minutes >= h.lunchStart && minutes < h.lunchEnd) return false;
  return true;
}

// ─────────────────────────────────────────────────────────
// [수정2] "이 메시지를 누가 보냈나?" 진단 정보
//   GitHub Actions가 자동으로 넣어주는 환경변수를 읽습니다. (설정 불필요)
//   로그 맨 위와 슬랙 메시지 맨 아래에 찍혀서, 앞으로 이상한 알림이 오면
//   어느 워크플로 / 어떤 모드 / 어느 커밋이 보냈는지 바로 알 수 있습니다.
// ─────────────────────────────────────────────────────────
const RUN_INFO = {
  workflow: process.env.GITHUB_WORKFLOW || '로컬실행',
  event: process.env.GITHUB_EVENT_NAME || '-',          // schedule(예약) / workflow_dispatch(수동)
  sha: (process.env.GITHUB_SHA || '-').slice(0, 7),     // 실행에 쓰인 코드 버전
  runId: process.env.GITHUB_RUN_ID || '-',
  mode: (process.env.MONITOR_MODE || 'auto').toLowerCase(),
};
function runFooter() {
  return `_발신: ${RUN_INFO.workflow} · ${RUN_INFO.event} · mode=${RUN_INFO.mode} · ${RUN_INFO.sha} · run ${RUN_INFO.runId}_`;
}

// ===== 설정 =====
// [수정4] 시즌별 좋아요 수집 설정.
//   season : 시트 탭 이름 앞부분 (예: 26FW → '26FW_30분기록' 탭에 누적)
//   tags   : 무신사 브랜드 페이지 주소의 tag= 값
//   ★ 27SS를 추가하려면 아래 주석의 줄을 풀고 tag 값을 실제 무신사 주소에 맞게 바꾸세요.
//     (무신사 브랜드 페이지에서 시즌 탭을 눌렀을 때 주소창의 tag= 값)
// [수정48] 2026-12-09: 이제 '시즌설정' 탭에서 자동으로 읽습니다 (코드 수정 불필요).
//   시즌설정 A열 시즌(예: 27SS)·B열 ON 이면 수집. D열 '무신사 태그'가 비어 있으면
//   SS → YYSPRING, YYSUMMER / FW → YYFALL, YYWINTER 로 자동. 다르면 D열에 쉼표로 적기.
//   시즌설정을 못 읽거나 ON 시즌이 하나도 없으면 아래 기본값으로 동작.
const DEFAULT_VIEWER_SEASONS = [
  { season: '26FW', tags: ['26FALL', '26WINTER'] },
];
let VIEWER_SEASONS = DEFAULT_VIEWER_SEASONS;
const SEASON_TAG_COL_TITLE = '무신사 태그';
const defaultSeasonTags = (season) => {
  const m = /^(\d{2})(SS|FW)$/.exec(season);
  if (!m) return [];
  return m[2] === 'SS' ? [`${m[1]}SPRING`, `${m[1]}SUMMER`] : [`${m[1]}FALL`, `${m[1]}WINTER`];
};
// 최신 시즌이 앞 (수집원본·일별 기록의 기본 시즌 = 맨 앞)
const seasonOrder = (s) => { const m = /^(\d{2})(SS|FW)$/.exec(s); return m ? Number(m[1]) * 2 + (m[2] === 'FW' ? 1 : 0) : -1; };
async function loadViewerSeasons(sheets) {
  try {
    const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: "'시즌설정'!A1:D" })).data.values || [];
    if (rows.length && !String(rows[0]?.[3] || '').trim()) {
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: "'시즌설정'!D1", valueInputOption: 'RAW', requestBody: { values: [[SEASON_TAG_COL_TITLE]] } });
    }
    const on = (v) => v === true || /^(예|y|yes|o|true|on|1)$/i.test(String(v ?? '').trim());
    const list = [];
    for (const r of rows.slice(1)) {
      const season = String(r[0] || '').trim().toUpperCase();
      if (!/^\d{2}(SS|FW)$/.test(season) || !on(r[1]) || list.some((x) => x.season === season)) continue;
      const typed = String(r[3] || '').split(/[,\s]+/).map((t) => t.trim().toUpperCase()).filter(Boolean);
      list.push({ season, tags: typed.length ? typed : defaultSeasonTags(season) });
    }
    list.sort((a, b) => seasonOrder(b.season) - seasonOrder(a.season));
    if (list.length) VIEWER_SEASONS = list;
    else console.warn('[경고] 시즌설정에 ON 시즌이 없어 기본값(26FW)으로 수집');
  } catch (e) { console.warn(`[경고] 시즌설정 읽기 실패 → 기본값(26FW)으로 수집: ${e.message}`); }
  console.log(`[진단] 수집 시즌: ${VIEWER_SEASONS.map((x) => `${x.season}(${x.tags.join(',')})`).join(' / ')}`);
}
// [수정51] 2026-12-10: 같은 코드를 다른 브랜드(키뮤어 등) 저장소에서도 쓰도록 브랜드는 환경변수로.
//   BRAND_SLUG = 무신사 브랜드 주소의 영문 이름 (musinsa.com/brand/○○○), BRAND_LABEL = 시트·슬랙에 쓰는 이름
const BRAND_SLUG = process.env.BRAND_SLUG === undefined ? 'codegraphy' : process.env.BRAND_SLUG.trim(); // 설정은 했는데 비어 있으면 '' → 수집 중단(다른 브랜드 목록이 섞이지 않게)
const LISTING_SOURCE = (process.env.LISTING_SOURCE || 'brand').trim().toLowerCase(); // [수정53] brand | registry
const listingUrl = (tag) => `https://www.musinsa.com/brand/${BRAND_SLUG}/products?tag=${tag}&gf=A`;
const SPREADSHEET_ID = process.env.VIEWER_SPREADSHEET_ID;
// [수정20] 탭 이름 정리 (2026-12-09): 'XXFW좋아요_현황' → 'XXFW_30분기록' (옛 탭은 ensureViewerHistoryTab이 이름만 바꿈)
const SHEET_NAME = '26FW_30분기록';   // 26FW 30분 기록 (옛 이름 26FW좋아요_현황, 그 전엔 시트1)
const seasonLogSheet = (season) => `${season}_30분기록`; // 시즌별 누적 탭 이름 규칙
const OLD_SEASON_LOG_RE = /^(\d{2}(?:SS|FW))좋아요_현황$/; // [수정20] 옛 이름 규칙
const LIKE_LOG_HEADER = ['상품번호', '상품명', '날짜', '시간', '보는 사람 수', '좋아요', '직전 대비 증감', '오늘 증가분',
  // [수정23] 2026-12-09: 민혁님 수집 항목 전부를 30분 줄에 같이 (I~AA열)
  '구분', '판매 상태', '누적 구매수', '누적 조회수', '정가', '판매가', '할인율', '최종가', '딱지', '리뷰수', '평점',
  '배송', '출고 예정', '도착 예정', '품절임박', '카테고리', '카테고리 코드', '카테고리 순위', '행사', // [수정47] '우리행사' → '행사' (무신사 행사 딱지도 같이 들어가므로)
  // [수정26] 2026-12-09: 무신사 화면의 카테고리 단계(대 > 중 > 소)와 브랜드 (AB~AE열, 수집기 v1.3.0부터)
  '대분류', '중분류', '소분류', '브랜드',
  // [수정40] 직전 회차 대비 누적 구매수 증가 = 그 30분 동안 팔린 수 (AF열)
  '구매 증가(직전 대비)'];
// 열 번호(1부터) → 열 글자 (27 → AA)
function colLetter(n) { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
const LIKE_LOG_LAST_COL = colLetter(LIKE_LOG_HEADER.length); // AF (32칸)

// [수정40] 30분기록 탭들에서 상품별 마지막 누적 구매수 (A=상품번호, K=누적 구매수). 빈칸은 건너뜀.
// [수정41] 같은 줄의 품절임박(W열)도 기억 → out.soon (Map 상품번호 → true/false)
// [수정47] 오늘 날짜(C열)의 첫 누적 구매수도 기억 → out.firstToday (일별_판매조회에 어제 줄이 없을 때 '하루 판매' 기준)
async function lastPurchases(sheets, tabs, today = '') {
  const out = new Map();
  out.soon = new Map();
  out.firstToday = new Map();
  const [ty, tm, td] = String(today).split('-').map(Number);
  const todaySerial = ty ? (Date.UTC(ty, tm - 1, td) - Date.UTC(1899, 11, 30)) / 86400000 : null;
  const isToday = (c) => (typeof c === 'number' ? Math.floor(c) === todaySerial : String(c ?? '').trim() === today);
  for (const tab of tabs) {
    try {
      const r = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: SPREADSHEET_ID, ranges: [`'${tab}'!A2:A`, `'${tab}'!K2:K`, `'${tab}'!W2:W`, `'${tab}'!C2:C`], valueRenderOption: 'UNFORMATTED_VALUE',
      });
      const a = r.data.valueRanges?.[0]?.values || [], k = r.data.valueRanges?.[1]?.values || [], w = r.data.valueRanges?.[2]?.values || [], c = r.data.valueRanges?.[3]?.values || [];
      for (let i = 0; i < a.length; i++) {
        const code = String(a[i]?.[0] ?? '').trim();
        const v = k[i]?.[0];
        if (!code || v === undefined || v === '' || !Number.isFinite(Number(v))) continue;
        out.set(code, Number(v));
        out.soon.set(code, String(w[i]?.[0] ?? '').trim() === 'Y');
        if (today && !out.firstToday.has(code) && isToday(c[i]?.[0])) out.firstToday.set(code, Number(v));
      }
    } catch (e) { console.warn(`[경고] '${tab}' 직전 구매수 읽기 실패: ${e.message}`); }
  }
  return out;
}
// [수정28] 무신사 딱지 중 '행사' 표시(결산 빅세일 등)를 우리행사 칸에 같이 넣음.
//   늘 붙어 있는 속성 딱지는 제외. 새 속성 딱지가 행사로 잘못 잡히면 아래 목록에 추가하면 됨.
const NON_EVENT_LABELS = ['무신사단독', '단독', '아울렛', 'earth', '무신사에디션', '무신사 스탠다드', '부티크', '무료배송', '해외배송', '예약배송', '예약', '스페셜오더', '리퍼브', '중고', 'K-커넥트'];
// [수정35] 수집기 v1.3.1부터는 딱지 색으로 자동 구분: 배경색 있는 딱지 = 행사. (옛 데이터는 위 제외 목록으로 구분)
function musinsaEventLabels(labels, info) {
  if (Array.isArray(info) && info.length) return [...new Set(info.filter((x) => x && x.name && String(x.bg || '').trim()).map((x) => String(x.name).trim()))];
  return [...new Set((labels || []).map((n) => String(n || '').trim()).filter((n) => n && !NON_EVENT_LABELS.includes(n)))];
}
function withMusinsaEvents(promoText, d) {
  const ev = musinsaEventLabels(d && d.labels, d && d.labelInfo);
  const all = [...String(promoText || '').split('·').map((x) => x.trim()).filter(Boolean), ...ev];
  return [...new Set(all)].join('·');
}
// [수정38] '구분' 칸 값: 당사 = 코드그라피, 경쟁 = 타사브랜드 (예전 값 우리/경쟁은 relabelKinds가 바꿈)
const KIND_OURS = (process.env.BRAND_LABEL || '코드그라피').trim(); // [수정51]
const KIND_COMP = '타사브랜드';
async function relabelKinds(sheets) {
  const map = { '우리': KIND_OURS, '경쟁': KIND_COMP };
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(title,gridProperties(rowCount)))' });
    const rowsOf = (t) => (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === t)?.gridProperties?.rowCount || 0;
    for (const [tab, col] of [[SHEET_NAME, 'I'], [SALES_SHEET, 'X']]) {
      const n = rowsOf(tab);
      if (!n) continue;
      const from = Math.max(2, n - 6000); // 구분 칸은 2026-12-09부터라 최근 줄만 보면 됨
      const vals = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${tab}'!${col}${from}:${col}${n}` })).data.values || [];
      if (!vals.some((r) => map[String(r[0] || '').trim()])) continue;
      const out = vals.map((r) => [map[String(r[0] || '').trim()] || (r[0] ?? '')]);
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${tab}'!${col}${from}`, valueInputOption: 'RAW', requestBody: { values: out } });
      console.log(`   [안내] '${tab}' 구분 칸 우리/경쟁 → ${KIND_OURS}/${KIND_COMP} (${out.length}줄 확인)`);
    }
  } catch (e) { console.warn(`[경고] 구분 값 바꾸기 실패: ${e.message}`); }
}
// [수정26] 카테고리 단계·브랜드 4칸. 수집기 v1.3.0 전 데이터는 중분류만(기존 '카테고리' 값) 채움
function catBrandCols(d) {
  const c = (d && d.category) || {};
  const v = (x) => (x === null || x === undefined ? '' : x);
  return [v(c.d1Name), v(c.d2Name ?? c.name), v(c.d3Name), v(d && d.brand && d.brand.name)];
}
// [수정3] 리스팅 이탈 품절 알림(🚨/⚠️/↩️)을 상품등록 D열 감시와 맞춥니다.
//   'on_only'  : 상품등록 D열 ON + 시즌설정 ON 인 상품만 알림 (권장, 기본값)
//   'skip_off' : D열이 OFF인 상품만 빼고, 상품등록에 없는 상품은 계속 알림
const LISTING_ALERT_POLICY = 'on_only';
const SNAPSHOT_SHEET = '좋아요_현황';     // 직전 좋아요 값 보관 탭 (없으면 자동 생성)
const SALES_SPIKE_THRESHOLD = Number(process.env.SALES_SPIKE_THRESHOLD || 50); // [수정41][수정42] 30분간 구매가 이만큼 늘면 판매 급등 알림 (사용자: 50개)
const MISSING_SHEET = '품절_추적';        // 리스팅에서 사라진 상품 보관 탭 (없으면 자동 생성)
const VIEWER_THRESHOLD = Number(process.env.VIEWER_THRESHOLD || 50);         // 보는인원 알림 기준 [수정62] 브랜드별로 yml env VIEWER_THRESHOLD로 바꿀 수 있음
const LIKE_SPIKE_THRESHOLD = Number(process.env.LIKE_SPIKE_THRESHOLD || 10); // 30분간 좋아요가 이만큼 늘면 별도 알림 [수정62] env 가능
const MISSING_KEEP_DAYS = 30;            // 이 기간 넘게 안 돌아오면 추적 목록에서 제거
const DROP_GUARD_RATIO = 0.2;            // 상품 수가 직전 대비 이 비율 넘게 줄면 품절 판정 건너뜀
const BRAND_LABEL = KIND_OURS; // [수정51] 환경변수 BRAND_LABEL
const LIKE_API = 'https://like.musinsa.com/like/api/v2/liketypes/goods/counts';
const LIKE_CHUNK = 30;                   // 좋아요 API 한 번에 물어볼 상품 수
// ================

function productUrl(code) {
  return `https://www.musinsa.com/products/${code}`;
}

function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function nowKST() {
  const now = new Date(currentTime().getTime() + 9 * 60 * 60 * 1000);
  return { date: now.toISOString().slice(0, 10), time: now.toISOString().slice(11, 16) };
}

// 'YYYY-MM-DD' -> 'MM/DD'
function shortDate(date) {
  return date.slice(5).replace('-', '/');
}

// 두 날짜 사이 일수
function daysBetween(fromDate, toDate) {
  const a = new Date(`${fromDate}T00:00:00Z`);
  const b = new Date(`${toDate}T00:00:00Z`);
  if (isNaN(a) || isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

// 증감을 '+7' / '-2' / '0' 형태로
function signed(n) {
  if (n === null) return '';
  return n > 0 ? `+${n}` : String(n);
}

// ─────────────────────────────────────────────────────────
// 1. 리스팅 페이지에서 상품 목록(코드+이름) 수집 (가상 스크롤 대응)
// ─────────────────────────────────────────────────────────
async function getProductList(page, listingUrl) {
  console.log(`[1/5] 상품 목록 수집 중... (${listingUrl})`);
  await page.goto(listingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

  try {
    await page.waitForSelector('a[href*="/products/"]', { timeout: 20000 });
  } catch (e) {
    console.log('   [경고] 20초 내에 상품 링크를 못 찾았어요.');
  }

  const products = new Map();
  let prevCount = 0;
  let stableRounds = 0;
  let round = 0;

  while (stableRounds < 4 && round < 40) {
    round++;
    const items = await page.$$eval('a[href*="/products/"]', (links) => {
      return links.map((a) => {
        const href = a.getAttribute('href') || '';
        const match = href.match(/\/products\/(\d+)/);
        if (!match) return null;
        const img = a.querySelector('img');
        const name = img ? img.getAttribute('alt') : null;
        return { code: match[1], name: name || '' };
      }).filter(Boolean);
    });

    items.forEach((item) => {
      if (item.code && !products.has(item.code)) {
        products.set(item.code, item.name);
      }
    });

    if (products.size === prevCount) {
      stableRounds++;
    } else {
      stableRounds = 0;
      prevCount = products.size;
    }

    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 1.5));
    await page.waitForTimeout(1200);
  }

  console.log(`   -> 최종 ${products.size}개 상품 수집 완료`);
  return Array.from(products.entries()).map(([code, name]) => ({ code, name }));
}

// ─────────────────────────────────────────────────────────
// 2. 좋아요 수를 API로 한 번에 수집 (페이지 열지 않음, 로그인 불필요)
//    화면 표시값은 "1.7천"처럼 축약되므로 반드시 API로 가져와야 정확함
// ─────────────────────────────────────────────────────────
async function fetchLikes(codes) {
  console.log('[2/5] 좋아요 수 수집 중 (API)...');
  const result = new Map();

  for (let i = 0; i < codes.length; i += LIKE_CHUNK) {
    const chunk = codes.slice(i, i + LIKE_CHUNK).map(Number);
    try {
      const res = await fetch(LIKE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relationIds: chunk }),
      });
      if (!res.ok) {
        console.log(`   [경고] 좋아요 API 응답 오류 (status: ${res.status})`);
        continue;
      }
      const json = await res.json();
      const items = json?.data?.contents?.items || [];
      items.forEach((it) => result.set(String(it.relationId), it.count));
    } catch (e) {
      console.log(`   [경고] 좋아요 API 호출 실패: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 300)); // 서버 배려용 짧은 간격
  }

  console.log(`   -> ${result.size}/${codes.length}개 좋아요 수집 완료`);
  return result;
}

// ─────────────────────────────────────────────────────────
// 3. 보는 사람 수 · 상품 상세(품절/옵션/재고)  [수정16-브라우저수집]
//   지금까지의 경과:
//     [수정-시청자0명] 상세페이지 배지 읽기 → [수정14] 무신사 API 직접 호출
//     → 둘 다 무신사 보안 시스템이 "프로그램이 보낸 요청"으로 보고 403 차단.
//       (회사 PC에서 실행해도 똑같이 막힘. 사람이 쓰는 크롬에서는 정상)
//   [수정16] 바꾼 방식:
//     사용자 크롬에 설치한 수집 스크립트(Tampermonkey)가 30분마다
//     보는 사람 수·상세·옵션·재고를 확인해서 시트의 '브라우저_수집' 탭에 적어 둡니다.
//     이 코드는 무신사에 직접 묻지 않고, 그 탭을 "읽기만" 합니다.
//   안전장치:
//     수집 시각이 BROWSER_MAX_AGE_MIN(50분)보다 오래됐으면 "모름"으로 처리합니다.
//       - 보는 사람 수 → 빈칸 (0명과 구분)
//       - 품절 판정   → "조회 실패"로 처리해서 잘못된 품절/재입고 알림을 보내지 않음
// ─────────────────────────────────────────────────────────
const BROWSER_SHEET = '브라우저_수집';   // 크롬 수집 결과가 들어오는 탭 (Apps Script가 만들고 덮어씀)
const BROWSER_MAX_AGE_MIN = 50;          // 이보다 오래된 수집 결과는 쓰지 않음 (분)
let browserCachePromise = null;          // 한 번 실행에 탭을 한 번만 읽도록 기억해 두는 곳

// '브라우저_수집' 탭 읽기 → Map(상품번호 → { t: 수집시각, viewers: 보는 사람 수, stock: 상세·옵션·재고, error })
//   보는 사람 수 쪽(main)과 품절 쪽(runStockMonitor)이 같이 씁니다.
function loadBrowserCache(sheets, spreadsheetId) {
  if (!browserCachePromise) browserCachePromise = (async () => {
    const map = new Map();
    try {
      const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `'${BROWSER_SHEET}'!A2:E` });
      for (const r of res.data.values || []) {
        const code = String(r[0] || '').trim();
        if (!/^\d{5,}$/.test(code)) continue;
        let stock = null;
        try { stock = r[3] ? JSON.parse(r[3]) : null; } catch { stock = { error: '품절 데이터 형식 오류' }; }
        map.set(code, { t: String(r[1] || ''), viewers: numOrNull(r[2]), stock, error: String(r[4] || '') });
      }
    } catch (e) {
      console.log(`   [경고] '${BROWSER_SHEET}' 탭을 못 읽었어요 (아직 크롬 수집을 한 번도 안 했으면 정상): ${e.message}`);
    }
    // 진단: 가장 최근 수집이 몇 분 전인지
    const times = [...map.values()].map((v) => Date.parse(v.t)).filter(Number.isFinite);
    const latest = times.length ? Math.max(...times) : null;
    const ageMin = latest === null ? null : Math.round((currentTime().getTime() - latest) / 60000);
    console.log(`[진단] 브라우저 수집 데이터 ${map.size}개 · 마지막 수집 ${ageMin === null ? '없음' : `${ageMin}분 전`}`);
    if (ageMin === null || ageMin > BROWSER_MAX_AGE_MIN) {
      console.log(`   [경고] 크롬 수집이 ${BROWSER_MAX_AGE_MIN}분 넘게 안 됐어요. 노트북 크롬에 무신사 탭이 열려 있는지 확인해 주세요.`);
    }
    return map;
  })();
  return browserCachePromise;
}

// [수정64] 크롬 수집 끊김 알림 (2026-12-15 사용자 요청): 브라우저_수집 마지막 수집이 2시간 넘으면
//   담당자 개인 슬랙(env SLACK_WEBHOOK_WATCHDOG, 슬랙 워크플로 웹후크 → 개인 DM)으로 한 번, 다시 들어오면 복구 알림 한 번.
//   상태는 숨김 탭 '수집_알림상태' A1 ('ok' 또는 'down:마지막 수집 시각'). 보내기 실패하면 상태를 안 바꿔 다음 회차에 다시 보냄.
const WATCHDOG_SHEET = '수집_알림상태';
const WATCHDOG_MIN = Number(process.env.WATCHDOG_MINUTES || 120);
async function collectWatchdog(sheets, cache) {
  const url = process.env.SLACK_WEBHOOK_WATCHDOG;
  if (!url) return;
  try {
    const times = [...cache.values()].map((v) => Date.parse(v.t)).filter(Number.isFinite);
    if (!times.length) return; // 아직 한 번도 수집 안 한 새 시트
    const latest = Math.max(...times), ageMin = Math.round((currentTime().getTime() - latest) / 60000);
    await ensureSheets(sheets, [WATCHDOG_SHEET]);
    const cell = String((await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${WATCHDOG_SHEET}'!A1` })).data.values?.[0]?.[0] || 'ok');
    const kst = (ms) => { const d = new Date(ms + 9 * 3600000).toISOString(); return `${shortDate(d.slice(0, 10))} ${d.slice(11, 16)}`; };
    const hours = (min) => (min >= 120 ? `${Math.round(min / 6) / 10}시간` : `${min}분`);
    let text = '', next = cell;
    if (ageMin > WATCHDOG_MIN && !cell.startsWith('down')) {
      text = `⚠️ ${BRAND_LABEL} 크롬 수집 끊김: 마지막 수집 ${kst(latest)} (${hours(ageMin)} 전)\n보는 사람 수·누적 구매가 안 들어와요. 중앙 노트북이 켜져 있는지, 크롬 무신사 탭·Tampermonkey가 살아 있는지 확인해 주세요.`;
      next = `down:${new Date(latest).toISOString()}`;
    } else if (ageMin <= WATCHDOG_MIN && cell.startsWith('down')) {
      const from = Date.parse(cell.slice(5));
      text = `✅ ${BRAND_LABEL} 크롬 수집 다시 들어옴 (${kst(latest)})${Number.isFinite(from) ? ` · 끊긴 시간 ${kst(from)} ~ ${kst(latest)} (${hours(Math.round((latest - from) / 60000))})` : ''}`;
      next = 'ok';
    }
    if (!text) return;
    if (DRY_RUN) { console.log(`[수집 끊김 알림 DRY-RUN] ${text}`); return; }
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!res.ok) { console.warn(`[경고] 수집 끊김 알림 실패 (status: ${res.status})`); return; }
    await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${WATCHDOG_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values: [[next]] } });
    console.log(`   -> 수집 끊김 알림 보냄 (${next})`);
  } catch (e) {
    console.warn(`[경고] 수집 끊김 점검 실패: ${e.message}`);
  }
}

// 이 수집 결과가 충분히 최신인가? (50분 이내)
function isFresh(entry) {
  const t = Date.parse(entry?.t);
  return Number.isFinite(t) && currentTime().getTime() - t <= BROWSER_MAX_AGE_MIN * 60000;
}

// 보는 사람 수 꺼내기 + 결과 집계 (로그 요약용)
const viewerStats = { ok: 0, stale: 0, missing: 0, error: 0 };
function viewerFromBrowser(cache, code) {
  const c = cache.get(code);
  if (!c) { viewerStats.missing++; return null; }          // 크롬이 아직 이 상품을 확인 안 함 (새 상품 등)
  if (!isFresh(c)) { viewerStats.stale++; return null; }   // 50분 넘은 옛날 값 → 쓰지 않음
  if (c.viewers === null) { viewerStats.error++; return null; } // 크롬도 확인 실패
  viewerStats.ok++;
  return c.viewers;
}

// 리스팅에서 사라진 상품이 "품절"인지 다른 사유인지 판별
// [수정16] 1순위: 크롬 수집 결과(상세 정보)로 판별 / 2순위: 예전처럼 상세페이지 글자로 판별
async function classifyMissing(page, code, cache) {
  const c = cache && cache.get(code);
  if (c && isFresh(c) && c.stock && !c.stock.error) {
    const s = c.stock;
    if (s.gone) return '페이지없음';
    const d = s.detail || {};
    if (d.goodsSaleType === 'SOLDOUT' || (d.goodsSaleType === 'SALE' && d.isOutOfStock)) return '전체품절';
    if (d.goodsSaleType === 'STOP_SALE') return '판매중지';
  }
  try {
    const res = await page.goto(productUrl(code), { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2500);

    if (res && res.status() >= 400) return '페이지없음';

    const bodyText = await page.evaluate(() => document.body.innerText);
    if (/품절|재입고\s*알림|SOLD\s*OUT/i.test(bodyText)) return '전체품절';
    if (/판매\s*(중지|종료)|판매하지\s*않는|존재하지\s*않/i.test(bodyText)) return '판매중지';
    return '확인필요';
  } catch (e) {
    return '확인필요';
  }
}

// ─────────────────────────────────────────────────────────
// [수정44] 시즌별 수집원본 파일 (2026-12-09)
//   공유 드라이브 무신사 > 수집원본 폴더에 '수집원본_26FW' 같은 파일을 자동으로 만들고
//   30분기록·일별_판매조회를 그 파일에도 전부 쌓습니다. (본 시트는 보기용)
//   처음 한 번은 본 시트에 있던 기록을 통째로 옮겨 적습니다. 실패해도 본 시트 기록·알림은 계속.
// ─────────────────────────────────────────────────────────
const RAW_FOLDER_ID = process.env.RAW_FOLDER_ID || '1HMvRVKFdoDP02HHCj8F7zlwuG-tqxt5j';
const RAW_LOG_TAB = '30분기록';
const RAW_SALES_TAB = '일별_판매조회';
const rawFileName = (season) => `수집원본_${season}`;
const rawIdCache = new Map();
function getDrive() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/drive'] });
  return google.drive({ version: 'v3', auth });
}
async function ensureColsIn(sheets, spreadsheetId, title, need) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(sheetId,title,gridProperties(columnCount)))' });
  const prop = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === title);
  if (!prop) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [
      { addSheet: { properties: { title, gridProperties: { columnCount: need, frozenRowCount: 1 } } } },
    ] } });
    return;
  }
  const have = prop.gridProperties?.columnCount || 0;
  if (have < need) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [
      { appendDimension: { sheetId: prop.sheetId, dimension: 'COLUMNS', length: need - have } },
    ] } });
  }
}
async function getRawFileId(sheets, season) {
  if (rawIdCache.has(season)) return rawIdCache.get(season);
  const drive = getDrive();
  const name = rawFileName(season);
  const r = await drive.files.list({
    q: `name = '${name}' and '${RAW_FOLDER_ID}' in parents and trashed = false and mimeType = 'application/vnd.google-apps.spreadsheet'`,
    fields: 'files(id,name)', supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  let id = r.data.files?.[0]?.id;
  if (!id) {
    const c = await drive.files.create({
      requestBody: { name, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [RAW_FOLDER_ID] },
      fields: 'id', supportsAllDrives: true,
    });
    id = c.data.id;
    const meta = await sheets.spreadsheets.get({ spreadsheetId: id, fields: 'sheets(properties(sheetId,title))' });
    const first = meta.data.sheets[0].properties.sheetId;
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: [
      { updateSheetProperties: { properties: { sheetId: first, title: RAW_LOG_TAB, gridProperties: { frozenRowCount: 1 } }, fields: 'title,gridProperties.frozenRowCount' } },
    ] } });
    console.log(`   [수집원본] '${name}' 파일을 새로 만들었어요 (https://docs.google.com/spreadsheets/d/${id})`);
  }
  // 제목줄은 매번 최신으로 (칸이 늘어난 경우 대비)
  await ensureColsIn(sheets, id, RAW_LOG_TAB, LIKE_LOG_HEADER.length);
  await ensureColsIn(sheets, id, RAW_SALES_TAB, SALES_HEADER.length);
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: id, requestBody: { valueInputOption: 'RAW', data: [
    { range: `'${RAW_LOG_TAB}'!A1`, values: [LIKE_LOG_HEADER] },
    { range: `'${RAW_SALES_TAB}'!A1`, values: [SALES_HEADER] },
  ] } });
  rawIdCache.set(season, id);
  return id;
}
async function rawIsEmpty(sheets, id, tab) {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${tab}'!A2:A3` });
  return !(r.data.values || []).length;
}
// 본 시트 탭 → 수집원본 탭으로 기존 기록 전체 복사 (수집원본이 비어 있을 때 한 번만)
async function copyAllToRaw(sheets, fromTab, id, toTab, lastCol) {
  const CHUNK = 3000;
  let start = 2, total = 0;
  for (;;) {
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `'${fromTab}'!A${start}:${lastCol}${start + CHUNK - 1}`,
      valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING',
    });
    const rows = r.data.values || [];
    if (!rows.length) break;
    await sheets.spreadsheets.values.append({
      spreadsheetId: id, range: `'${toTab}'!A:${lastCol}`, valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS', requestBody: { values: rows },
    });
    total += rows.length;
    if (rows.length < CHUNK) break;
    start += CHUNK;
  }
  console.log(`   [수집원본] '${fromTab}' 기존 기록 ${total}줄을 수집원본 '${toTab}'으로 옮겨 적음`);
  return total;
}
// 30분기록: 이번 회차 줄을 시즌 수집원본에도 추가 (처음이면 본 시트 기록 전체 복사)
async function mirrorLogToRaw(sheets, season, rows) {
  try {
    const id = await getRawFileId(sheets, season);
    if (await rawIsEmpty(sheets, id, RAW_LOG_TAB)) {
      await copyAllToRaw(sheets, seasonLogSheet(season), id, RAW_LOG_TAB, LIKE_LOG_LAST_COL); // 이번 회차 줄도 포함됨
      return false; // [수정50] 처음 옮겨 적은 회차에는 정리하지 않음
    }
    if (!rows.length) return false;
    await sheets.spreadsheets.values.append({
      spreadsheetId: id, range: `'${RAW_LOG_TAB}'!A:${LIKE_LOG_LAST_COL}`, valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS', requestBody: { values: rows },
    });
    console.log(`   [수집원본] ${rawFileName(season)} '${RAW_LOG_TAB}'에 ${rows.length}줄 추가`);
    return true;
  } catch (e) {
    console.warn(`[경고] 수집원본(${season}) 30분기록 쓰기 실패 — 본 시트 기록은 정상: ${e.message}`);
    return false;
  }
}
// [수정50] 2026-12-10 사용자 결정: 본 시트 'XXFW_30분기록'은 최근 14일만 남김 (전체 기록은 수집원본에).
//   안전장치: 지울 줄(맨 위부터 이어진 옛 날짜 줄)만큼 수집원본에도 그 날짜 이전 줄이 있고,
//   수집원본 전체 줄 수가 본 시트 이상일 때만 지움. 하나라도 못 읽으면 지우지 않음.
//   TRIM_LOG_DAYS=0 이면 정리 끔.
const TRIM_LOG_DAYS = Number(process.env.TRIM_LOG_DAYS ?? 14);
const ymdOf = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10);
  const m = String(v ?? '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
};
async function trimLogTab(sheets, season, today) {
  if (!(TRIM_LOG_DAYS > 0)) return;
  try {
    const [y, mo, d] = today.split('-').map(Number);
    const cutoff = new Date(Date.UTC(y, mo - 1, d) - (TRIM_LOG_DAYS - 1) * 86400000).toISOString().slice(0, 10); // 이 날짜부터 남김
    const tab = seasonLogSheet(season);
    const main = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${tab}'!C2:C`, valueRenderOption: 'UNFORMATTED_VALUE' })).data.values || [];
    let k = 0;
    while (k < main.length) { const dt = ymdOf(main[k]?.[0]); if (!dt || dt >= cutoff) break; k++; }
    if (!k) return;
    const id = await getRawFileId(sheets, season);
    const raw = (await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${RAW_LOG_TAB}'!C2:C`, valueRenderOption: 'UNFORMATTED_VALUE' })).data.values || [];
    const rawOld = raw.filter((r) => { const dt = ymdOf(r?.[0]); return dt && dt < cutoff; }).length;
    if (raw.length < main.length || rawOld < k) {
      console.warn(`[경고] '${tab}' 정리 안 함 — 수집원본 줄이 모자람 (본 ${main.length}/원본 ${raw.length}, 지울 ${k}/원본 옛 줄 ${rawOld})`);
      return;
    }
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
    const sid = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === tab)?.sheetId;
    if (sid === undefined) return;
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [
      { deleteDimension: { range: { sheetId: sid, dimension: 'ROWS', startIndex: 1, endIndex: 1 + k } } },
    ] } });
    console.log(`   [정리] '${tab}' ${cutoff} 이전 ${k}줄 삭제 (수집원본에 보관됨, 최근 ${TRIM_LOG_DAYS}일 남김)`);
  } catch (e) {
    console.warn(`[경고] '${seasonLogSheet(season)}' 정리 실패 — 지우지 않음: ${e.message}`);
  }
}
// 일별_판매조회: 오늘 줄을 현재 시즌 수집원본에 같은 방식(날짜+상품번호 1줄, 덮어쓰기)으로
async function mirrorSalesToRaw(sheets, season, rows, date) {
  try {
    if (!rows || !rows.length) return;
    const id = await getRawFileId(sheets, season);
    if (await rawIsEmpty(sheets, id, RAW_SALES_TAB)) {
      await copyAllToRaw(sheets, SALES_SHEET, id, RAW_SALES_TAB, SALES_LAST_COL); // 오늘 줄 포함
      return;
    }
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${RAW_SALES_TAB}'!A2:B`, valueRenderOption: 'FORMATTED_VALUE' });
    const at = new Map();
    (r.data.values || []).forEach((x, i) => { if (String(x[0] || '').trim() === date) at.set(String(x[1] || '').trim(), i + 2); });
    const updates = [], appends = [];
    for (const row of rows) {
      const n = at.get(String(row[1]));
      if (n) updates.push({ range: `'${RAW_SALES_TAB}'!A${n}:${SALES_LAST_COL}${n}`, values: [row] });
      else appends.push(row);
    }
    if (updates.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: id, requestBody: { valueInputOption: 'RAW', data: updates } });
    if (appends.length) await sheets.spreadsheets.values.append({
      spreadsheetId: id, range: `'${RAW_SALES_TAB}'!A:${SALES_LAST_COL}`, valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS', requestBody: { values: appends },
    });
    console.log(`   [수집원본] ${rawFileName(season)} '${RAW_SALES_TAB}' 갱신 ${updates.length} · 추가 ${appends.length}`);
  } catch (e) {
    console.warn(`[경고] 수집원본(${season}) 일별_판매조회 쓰기 실패 — 본 시트 기록은 정상: ${e.message}`);
  }
}

// ─────────────────────────────────────────────────────────
// 구글시트 공통
// ─────────────────────────────────────────────────────────
function getSheets() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

// 필요한 탭이 없으면 만들어 줍니다
async function ensureSheets(sheets, titles) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const existing = (meta.data.sheets || []).map((s) => s.properties && s.properties.title);
  const missing = titles.filter((t) => !existing.includes(t));
  if (missing.length === 0) return;

  console.log(`   [안내] 없는 탭을 새로 만듭니다: ${missing.join(', ')}`);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
    },
  });
}

// [수정26] 탭 칸 수가 need보다 적으면 오른쪽에 칸 추가
async function ensureColumns(sheets, title, need) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title,gridProperties(columnCount)))' });
  const prop = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === title);
  const have = prop?.gridProperties?.columnCount || 0;
  if (!prop || have >= need) return;
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [
    { appendDimension: { sheetId: prop.sheetId, dimension: 'COLUMNS', length: need - have } },
  ] } });
  console.log(`   [안내] '${title}' 탭 칸을 ${need}칸으로 늘림`);
}

// [수정8] 안전한 덮어쓰기: "먼저 새 값을 쓰고 → 남는 아래쪽 줄만 지움"
//   예전 방식(먼저 전부 지우고 → 새로 쓰기)은 쓰기 도중 에러가 나면 탭이 텅 비었습니다.
//   이 방식은 중간에 실패해도 최소한 예전 값 또는 새 값이 남습니다.
//   tab: 탭 이름, lastCol: 마지막 열 글자(예: 'J'), values: 헤더 포함 2차원 배열(1행부터)
async function safeOverwrite(sheets, tab, lastCol, values) {
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${tab}'!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values },
  });
  await sheets.spreadsheets.values.clear({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${tab}'!A${values.length + 1}:${lastCol}`,
  });
}

// 직전 회차 좋아요 값 읽기
async function readSnapshot(sheets) {
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SNAPSHOT_SHEET}!A2:J`,
    });
    const map = new Map();
    (res.data.values || []).forEach((r) => {
      const code = String(r[0] || '').trim();
      if (!code) return;
      map.set(code, {
        name: r[1] || '',
        date: r[2] || '',
        like: numOrNull(r[4]),      // E열: 그때의 현재 좋아요
        todayBase: numOrNull(r[7]), // H열: 오늘 00시 기준값
      });
    });
    console.log(`   -> 직전 기록 ${map.size}개 불러옴`);
    return map;
  } catch (e) {
    console.log(`   [안내] 직전 기록을 못 읽었어요 (첫 실행이면 정상): ${e.message}`);
    return new Map();
  }
}

// 좋아요_현황 탭 통째로 덮어쓰기 (행 수가 고정이라 용량이 안 늘어남)
async function writeSnapshot(sheets, all) {
  const header = [
    '상품번호', '상품명', '날짜', '시간',
    '현재 좋아요', '직전 좋아요', '30분 증감',
    '오늘 00시 좋아요', '오늘 증가분', '최근 보는 사람 수',
  ];
  const rows = all.map((p) => [
    p.code, p.name, p.date, p.time,
    p.like ?? '', p.prevLike ?? '', p.delta ?? '',
    p.todayBase ?? '', p.todayDelta ?? '', p.viewers ?? '',
  ]);

  await safeOverwrite(sheets, SNAPSHOT_SHEET, 'J', [header, ...rows]); // [수정8]
  console.log(`   -> '${SNAPSHOT_SHEET}' 탭 ${rows.length}행 갱신 완료`);
}

// 품절_추적 탭 읽기 (현재 리스팅에서 빠져있는 상품들)
async function readMissing(sheets) {
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${MISSING_SHEET}!A2:F`,
    });
    const map = new Map();
    (res.data.values || []).forEach((r) => {
      const code = String(r[0] || '').trim();
      if (!code) return;
      map.set(code, {
        name: r[1] || '',
        date: r[2] || '',
        time: r[3] || '',
        reason: r[4] || '',
        like: numOrNull(r[5]),
      });
    });
    return map;
  } catch (e) {
    return new Map();
  }
}

// 품절_추적 탭 덮어쓰기
async function writeMissing(sheets, missingMap) {
  const header = ['상품번호', '상품명', '사라진 날짜', '사라진 시간', '구분', '마지막 좋아요'];
  const rows = Array.from(missingMap.entries()).map(([code, m]) => [
    code, m.name, m.date, m.time, m.reason, m.like ?? '',
  ]);

  await safeOverwrite(sheets, MISSING_SHEET, 'F', [header, ...rows]); // [수정8]
  console.log(`   -> '${MISSING_SHEET}' 탭 ${rows.length}행 갱신 완료`);
}

// 기록용 탭에 추가 (A~H열) — append(맨 아래에 붙이기)만 사용. 기존 행은 절대 건드리지 않음.
// [수정4] 시즌별 탭 이름을 받도록 변경 (기본값은 26FW_30분기록)
async function appendLog(sheets, rows, sheetName = SHEET_NAME) {
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${sheetName}'!A:${LIKE_LOG_LAST_COL}`, // [수정23]
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
  console.log(`   -> '${sheetName}' 탭에 ${rows.length}개 행 기록 완료`);
}

// [수정4] 새 시즌 누적 탭(예: 27SS_30분기록)이 비어 있으면 1행에 제목만 넣음.
//   이미 무언가 들어 있으면(26FW처럼) 아무것도 하지 않습니다.
async function ensureLogHeader(sheets, sheetName) {
  // [수정23-보완] 탭 칸 수가 27칸보다 적으면 칸부터 늘림 (기존 탭은 A~H 8칸뿐이라 I1 쓰기가 막혔음)
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title,gridProperties(columnCount)))' });
  const prop = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === sheetName);
  const need = LIKE_LOG_HEADER.length;
  if (prop && (prop.gridProperties?.columnCount || 0) < need) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [
      { appendDimension: { sheetId: prop.sheetId, dimension: 'COLUMNS', length: need - (prop.gridProperties?.columnCount || 0) } },
    ] } });
    console.log(`   [안내] '${sheetName}' 탭 칸을 ${need}칸으로 늘림`);
  }
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${sheetName}'!A1:${LIKE_LOG_LAST_COL}1` });
  const first = (res.data.values || [])[0] || [];
  if (first.some((v) => String(v).trim())) {
    // [수정47] 제목 오타·옛 이름 바로잡기 ('상품번화' → '상품번호', '우리행사' → '행사')
    const fixes = [];
    first.forEach((v, i) => {
      const t = String(v || '').trim();
      if ((t === '상품번화' && i === 0) || (t === '우리행사' && LIKE_LOG_HEADER[i] === '행사')) fixes.push({ range: `'${sheetName}'!${colLetter(i + 1)}1`, values: [[LIKE_LOG_HEADER[i]]] });
    });
    if (fixes.length) {
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data: fixes } });
      console.log(`   [안내] '${sheetName}' 제목 ${fixes.length}칸 바로잡음`);
    }
    // [수정23] 기존 탭은 A~H 제목(사람이 고친 오타 포함)은 그대로 두고, I열부터 빈 제목만 채움
    // [수정26] 뒤에 새로 생긴 칸(AB~AE 등)도 비어 있는 제목부터 채움
    let from = 8;
    while (from < need && String(first[from] || '').trim()) from++;
    if (from < need) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID, range: `'${sheetName}'!${colLetter(from + 1)}1`,
        valueInputOption: 'RAW', requestBody: { values: [LIKE_LOG_HEADER.slice(from)] },
      });
      console.log(`   [안내] '${sheetName}' 탭 ${colLetter(from + 1)}~${LIKE_LOG_LAST_COL}열 제목 추가 (기존 줄은 그대로)`);
    }
    return;
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `'${sheetName}'!A1`,
    valueInputOption: 'RAW', requestBody: { values: [LIKE_LOG_HEADER] },
  });
  console.log(`   [안내] '${sheetName}' 탭이 비어 있어 제목줄만 추가했습니다.`);
}

// [수정3] 상품등록 D열 + 시즌설정을 "읽기만" 해서 품절 알림 대상 여부를 판단하는 지도 만들기.
//   반환: { ok: 읽기 성공 여부, status: Map(상품번호 → 'ON' | 'OFF') }
//   한 상품번호가 여러 줄이면 하나라도 ON이면 ON (품절 모니터와 같은 규칙)
async function readWatchStatus(sheets) {
  try {
    const get = async (range) => (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range })).data.values || [];
    const truthy = (v) => v === true || /^(예|y|yes|o|true|on|1)$/i.test(String(v || '').trim());
    const seasonOn = new Map((await get(`'시즌설정'!A2:B`)).map((r) => [String(r[0] || '').trim().toUpperCase(), truthy(r[1])]));
    const status = new Map();
    for (const r of await get(`'상품등록'!A2:D`)) {
      const code = String(r[1] || '').trim();
      if (!/^\d{5,}$/.test(code)) continue;
      const on = truthy(r[3]) && seasonOn.get(String(r[0] || '').trim().toUpperCase()) === true;
      if (on) status.set(code, 'ON');
      else if (!status.has(code)) status.set(code, 'OFF');
    }
    return { ok: true, status };
  } catch (e) {
    console.log(`   [경고] 상품등록/시즌설정 읽기 실패 → 이번 회차 품절 슬랙은 안전하게 보내지 않음: ${e.message}`);
    return { ok: false, status: new Map() };
  }
}

// 정책에 따라 "이 상품의 품절 알림을 보내도 되나?"
function listingAlertAllowed(watch, code) {
  if (!watch.ok) return false;
  const st = watch.status.get(code);
  if (LISTING_ALERT_POLICY === 'skip_off') return st !== 'OFF';
  return st === 'ON';
}

// ─────────────────────────────────────────────────────────
// 4. 슬랙 알림
// ─────────────────────────────────────────────────────────
// 품절 관련 Slack 알림은 한국시간 평일 09:00~12:00, 13:30~18:00에만 허용. ([수정1] 공통 함수 사용)
// 좋아요/실시간 시청자 알림은 기존처럼 24시간 유지.
function viewerStockSlackAllowed(date = currentTime()) {
  return isStockSlackTime(date);
}

// [수정41] 판매 급등·품절임박 알림 줄 뒤에 붙는 추가 정보 ([수정42] 기존 보는사람·좋아요·품절 알림엔 안 붙임): 30분 판매 / 오늘 판매 · 최종가(할인율) · 행사 · 카테고리 순위 · 품절임박
function alertTail(info, code) {
  const x = info && info.get(String(code));
  if (!x) return '';
  const parts = [];
  const sale = (v) => (typeof v === 'number' ? `${v >= 0 ? '+' : ''}${v}개` : v);
  const shown = (v) => typeof v === 'number' && v > 0; // [수정42] 0개·숨김은 안 보임
  const s30 = shown(x.buy30) ? `30분 ${sale(x.buy30)}` : '';
  const sDay = shown(x.day) ? `오늘 ${sale(x.day)}` : '';
  if (s30 || sDay) parts.push(`🛒 ${[s30, sDay].filter(Boolean).join(' / ')}`);
  if (x.final !== null) parts.push(`${x.final.toLocaleString('ko-KR')}원${x.rate ? `(${x.rate}%)` : ''}`);
  if (x.events) parts.push(`🏷 ${x.events}`);
  if (x.rank !== '' && x.rank !== null) parts.push(`${x.catName || '카테고리'} ${x.rank}위`);
  if (x.soon) parts.push('⏳ 품절임박');
  return parts.length ? `\n      ${parts.join('  ·  ')}` : '';
}

async function sendSlackAlert({ hot, spikes, soldOut, needCheck, returned, stamp, watch, review, info, salesSpikes = [], soonNew = [] }) {
  // [수정3] 상품등록 D열 OFF(또는 시즌 OFF) 상품은 품절 블록에서 뺍니다.
  //   좋아요/시청자(hot, spikes)는 감시 ON/OFF와 상관없이 그대로 보냅니다.
  const before = soldOut.length + needCheck.length + returned.length;
  soldOut = soldOut.filter((m) => listingAlertAllowed(watch, m.code));
  needCheck = needCheck.filter((m) => listingAlertAllowed(watch, m.code));
  returned = returned.filter((m) => listingAlertAllowed(watch, m.code));
  const removedByOff = before - (soldOut.length + needCheck.length + returned.length);
  // [수정41] 판매 급등·품절임박도 상품등록 D열(알림) OFF면 뺌
  salesSpikes = salesSpikes.filter((m) => listingAlertAllowed(watch, m.code));
  soonNew = soonNew.filter((m) => listingAlertAllowed(watch, m.code));
  if (removedByOff > 0) console.log(`[슬랙] 감시 OFF/미등록 상품 ${removedByOff}건은 품절 알림에서 제외 (정책: ${LISTING_ALERT_POLICY})`);

  // 품절 추적/기록(품절_추적 탭)은 유지하되 업무시간 외 Slack 메시지만 제외.
  if (!viewerStockSlackAllowed()) {
    const blocked = soldOut.length + needCheck.length + returned.length + soonNew.length;
    soldOut = [];
    needCheck = [];
    returned = [];
    soonNew = []; // [수정41] 품절임박은 품절 알림과 같은 시간대만
    console.log(`[슬랙] 업무시간 외: 좋아요/시청자 알림만 발송 (품절 알림 ${blocked}건 제외)`);
  }
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl && !DRY_RUN) {
    console.log('   [안내] SLACK_WEBHOOK_URL이 없어서 슬랙 알림은 건너뜁니다.');
    return;
  }
  const nothing =
    hot.length === 0 && spikes.length === 0 &&
    soldOut.length === 0 && needCheck.length === 0 && returned.length === 0 &&
    salesSpikes.length === 0 && soonNew.length === 0;
  if (nothing) return;

  console.log('[슬랙] 알림 발송 중...');
  const blocks = [];

  if (hot.length > 0) {
    const sorted = [...hot].sort((a, b) => b.viewers - a.viewers);
    const totalViewers = sorted.reduce((sum, h) => sum + h.viewers, 0);

    const lines = sorted.map((h, i) => {
      const likePart =
        h.like === null ? '' :
        `  ·  ♥ ${h.like.toLocaleString('ko-KR')}${h.delta ? ` (${signed(h.delta)})` : ''}`;
      return `${i + 1}. *<${h.url}|${h.name}>* — *${h.viewers}명*${likePart}`; // [수정42] 기존 형식 유지
    }).join('\n');

    blocks.push(
      `🔥 ${BRAND_LABEL} 실시간 시청자 ${VIEWER_THRESHOLD}명 이상 (${shortDate(stamp.date)} ${stamp.time} 기준)\n\n` +
      `총 ${sorted.length}개 상품 · 합계 ${totalViewers.toLocaleString('ko-KR')}명\n\n${lines}`
    );
  }

  if (spikes.length > 0) {
    const sorted = [...spikes].sort((a, b) => b.delta - a.delta);
    const lines = sorted.map((h, i) =>
      `${i + 1}. *<${h.url}|${h.name}>* — ♥ ${h.like.toLocaleString('ko-KR')} *(${signed(h.delta)})*  ·  ${h.viewers ?? '-'}명 보는 중`
    ).join('\n');

    blocks.push(`💗 좋아요 급등 (30분간 +${LIKE_SPIKE_THRESHOLD} 이상)\n\n${lines}`);
  }

  // [수정41] 판매 급등
  if (salesSpikes.length > 0) {
    const lines = [...salesSpikes].sort((a, b) => b.buy30 - a.buy30).map((m, i) =>
      `${i + 1}. *<${productUrl(m.code)}|${m.name}>* — *30분 +${m.buy30}개*${alertTail(info, m.code)}`
    ).join('\n');
    blocks.push(`🛒 판매 급등 (30분간 +${SALES_SPIKE_THRESHOLD}개 이상)\n\n${lines}`);
  }

  // [수정41] 품절임박 새로 뜸 — 품절 전에 재고 검토
  if (soonNew.length > 0) {
    const lines = soonNew.map((m, i) => `${i + 1}. *<${productUrl(m.code)}|${m.name}>*${alertTail(info, m.code)}`).join('\n');
    blocks.push(`⏳ 품절임박 표시가 새로 뜸 — 품절 전 재고 검토\n\n${lines}`);
  }

  if (soldOut.length > 0) {
    const sorted = [...soldOut].sort((a, b) => (b.like ?? 0) - (a.like ?? 0));
    const lines = sorted.map((m, i) =>
      `${i + 1}. *<${productUrl(m.code)}|${m.name}>*` +
      (m.like !== null ? `  ·  ♥ ${m.like.toLocaleString('ko-KR')}` : '')
    ).join('\n');

    blocks.push(`🚨 전체 품절로 내려감 — 재고 추가 검토\n\n${lines}`);
  }

  if (needCheck.length > 0) {
    const lines = needCheck.map((m, i) =>
      `${i + 1}. *<${productUrl(m.code)}|${m.name}>* — ${m.reason}`
    ).join('\n');

    blocks.push(`⚠️ 리스팅에서 사라짐 — 사유 확인 필요\n\n${lines}`);
  }

  if (returned.length > 0) {
    const lines = returned.map((m, i) => {
      const days = daysBetween(m.date, stamp.date);
      const gap = days === null ? '' : (days === 0 ? ' (당일)' : ` (${days}일 만에)`);
      return `${i + 1}. *<${productUrl(m.code)}|${m.name}>*${gap}`;
    }).join('\n');

    blocks.push(`↩️ 다시 올라옴 — 재입고 반영됨\n\n${lines}`);
  }

  // [수정36] 확인 요청 (새 딱지 등) — 알림이 나갈 때 같이 붙임
  if (review && review.lines.length) {
    blocks.push(`🔎 확인 요청 — 자동으로 처리했지만 맞는지 봐 주세요\n\n${review.lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`);
  }
  // [수정2] 메시지 맨 아래에 "누가 보냈는지" 한 줄 추가
  const text = blocks.join('\n\n───────────────\n\n') + '\n\n' + runFooter();
  if (DRY_RUN) {
    console.log(`[DRY-RUN] 좋아요 채널로 보냈을 메시지:\n${text}`);
    return;
  }
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });

  if (res.ok) {
    console.log('   -> 슬랙 알림 발송 완료');
    if (review && review.lines.length) { try { await review.markSent(); } catch (e) { console.warn(`[경고] 확인 요청 보냄 표시 실패: ${e.message}`); } }
  }
  else console.log(`   [경고] 슬랙 발송 실패 (status: ${res.status})`);
}

// ─────────────────────────────────────────────────────────
async function main() {
  if (!SPREADSHEET_ID) throw new Error('VIEWER_SPREADSHEET_ID 환경변수가 없습니다.');
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 환경변수가 없습니다.');

  if (!BRAND_SLUG) throw new Error('BRAND_SLUG(무신사 브랜드 주소 이름)가 비어 있어 보는 사람 수 수집을 건너뜁니다. 저장소 Variables에 넣어 주세요.'); // [수정51]
  const sheets = getSheets();
  await loadViewerSeasons(sheets); // [수정48]
  // [수정4] 설정된 시즌의 누적 탭도 없으면 만들기 (기존 탭은 그대로)
  const seasonLogTabs = VIEWER_SEASONS.map((s) => seasonLogSheet(s.season));
  await ensureSheets(sheets, [SNAPSHOT_SHEET, MISSING_SHEET, ...seasonLogTabs]);
  for (const tab of seasonLogTabs) await ensureLogHeader(sheets, tab);
  const prevMap = await readSnapshot(sheets);
  const missingMap = await readMissing(sheets);
  console.log(`   -> 현재 추적 중인 사라진 상품 ${missingMap.size}개`);

  const browser = await chromium.launch({ headless: true });
  // [수정-시청자0명] 기본 헤드리스 UA("HeadlessChrome")는 차단될 수 있어 일반 크롬처럼 접속
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  // ★ 다중 URL 처리: VIEWER_SEASONS 에 적힌 시즌·태그를 모두 수집 ([수정4])
  //   상품마다 어느 시즌 목록에서 찾았는지(season)를 같이 기억합니다.
  const productList = [];
  // [수정53] LISTING_SOURCE=registry: 무신사 브랜드 페이지에 시즌 태그가 없는 브랜드(키뮤어 등)는
  //   브랜드 목록 대신 '상품등록' 탭(시즌설정 ON 시즌)의 상품번호를 수집 대상으로 씀
  if (LISTING_SOURCE === 'registry') {
    const onSeasons = new Set(VIEWER_SEASONS.map((x) => x.season));
    const reg = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: "'상품등록'!A2:C" })).data.values || [];
    for (const r of reg) {
      const season = String(r[0] || '').trim().toUpperCase();
      const m = String(r[1] || '').match(/(\d{5,})/);
      if (m && onSeasons.has(season)) productList.push({ code: m[1], name: String(r[2] || '').trim(), season });
    }
    console.log(`   -> 상품등록에서 ${productList.length}개 (시즌 ${[...onSeasons].join(',')})`);
  }
  for (const { season, tags } of (LISTING_SOURCE === 'registry' ? [] : VIEWER_SEASONS)) {
    for (const tag of tags) {
      const products = await getProductList(page, listingUrl(tag));
      productList.push(...products.map((p) => ({ ...p, season })));
    }
  }

  // ★ 중복 제거 (같은 상품이 여러 태그에 있을 수 있음 → 먼저 찾은 시즌 기준)
  const uniqueProducts = [];
  const seenCodes = new Set();
  for (const p of productList) {
    if (seenCodes.has(p.code)) continue;
    seenCodes.add(p.code);
    uniqueProducts.push(p);
  }
  console.log(`   -> 총 ${uniqueProducts.length}개 상품 (중복 제거 후)\n`);

  if (!uniqueProducts.length) throw new Error('상품 목록 0개: 기존 스냅샷과 기록 보호를 위해 수집 중단');
  const likeMap = await fetchLikes(uniqueProducts.map((p) => p.code));

  console.log('[3/5] 각 상품 보는인원 확인 중... (크롬 수집 결과 읽기)');
  const stamp = nowKST();
  const all = [];
  // [수정16] 무신사에 직접 묻지 않고 '브라우저_수집' 탭을 한 번 읽어 둡니다.
  const browserCache = await loadBrowserCache(sheets, SPREADSHEET_ID);
  await collectWatchdog(sheets, browserCache); // [수정64]
  // [수정53] 상품등록에서 가져온 상품은 이름이 비어 있을 수 있음 → 크롬이 읽은 상품명으로 채움
  for (const p of uniqueProducts) if (!p.name) { const n = browserCache.get(p.code)?.stock?.detail?.goodsNm; if (n) p.name = n; }
  // [수정23] 상품등록 시즌 (브랜드 목록에 없는 상품의 30분 줄을 어느 시즌 탭에 넣을지)
  const seasonOfCode = new Map();
  try {
    const reg = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: "'상품등록'!A2:B" })).data.values || [];
    for (const r of reg) { const c = String(r[1] || '').trim(); if (/^\d{5,}$/.test(c) && !seasonOfCode.has(c)) seasonOfCode.set(c, String(r[0] || '').trim().toUpperCase()); }
  } catch (e) { console.warn(`[경고] 상품등록 시즌 읽기 실패: ${e.message}`); }
  // [수정24] 우리행사
  const promos = await readPromos(sheets);
  const promoAtNow = currentTime().getTime();
  const competitors = await readCompetitors(sheets); // [수정25]
  await ensureSeasonDropdowns(sheets); // [수정31] 시즌 칸 드롭다운
  await fillCompetitorInfo(sheets, browserCache); // [수정37] 브랜드·상품명 빈칸 자동 채움
  await relabelKinds(sheets); // [수정38]

  for (let i = 0; i < uniqueProducts.length; i++) {
    const { code, name, season } = uniqueProducts[i];
    const viewers = viewerFromBrowser(browserCache, code); // [수정16]
    const like = likeMap.has(code) ? likeMap.get(code) : null;

    const prev = prevMap.get(code);
    const prevLike = prev ? prev.like : null;
    const delta = (like !== null && prevLike !== null) ? like - prevLike : null;

    // 오늘 00시 기준값: 날짜가 바뀌었거나 기록이 없으면 지금 값으로 새로 잡음
    let todayBase;
    if (!prev || prev.date !== stamp.date || prev.todayBase === null) {
      todayBase = like;
    } else {
      todayBase = prev.todayBase;
    }
    const todayDelta = (like !== null && todayBase !== null) ? like - todayBase : null;

    const likeLog = like === null ? '?' : `♥${like}${delta !== null ? `(${signed(delta)})` : ''}`;
    // [수정14] 실패(null)일 때 "null명" 대신 "확인실패"로 표시
    const viewerLog = viewers === null ? '보는사람 확인실패' : `${viewers}명`;
    console.log(`   (${i + 1}/${uniqueProducts.length}) ${code} ${name} -> ${viewerLog}  ${likeLog}`);

    all.push({
      code, name, season, viewers, like, prevLike, delta, todayBase, todayDelta,
      date: stamp.date, time: stamp.time, url: productUrl(code),
    });
  }

  // [수정16] 보는 사람 수 결과 요약 (문제 생기면 여기부터 보세요)
  //   성공: 크롬이 50분 안에 확인한 값 / 오래됨: 크롬 수집이 멈춤 / 없음: 크롬이 아직 확인 안 한 상품 / 실패: 크롬도 확인 실패
  console.log(
    `[진단] 보는 사람 수 결과: 성공 ${viewerStats.ok}개 / 오래됨 ${viewerStats.stale}개 / ` +
    `없음 ${viewerStats.missing}개 / 실패 ${viewerStats.error}개 (전체 ${uniqueProducts.length}개)`
  );

  // ─── 사라진 상품 / 돌아온 상품 판정 ───────────────────────
  console.log('[4/5] 사라진 상품 확인 중...');
  const currentCodes = new Set(uniqueProducts.map((p) => p.code));
  const soldOut = [];
  const needCheck = [];
  const returned = [];

  // 돌아온 상품: 추적 목록에 있었는데 이번 리스팅에 다시 나타남
  for (const [code, m] of Array.from(missingMap.entries())) {
    if (currentCodes.has(code)) {
      returned.push({ code, ...m });
      missingMap.delete(code);
    }
  }

  // 새로 사라진 상품 (단, 수집이 덜 된 회차에서는 건너뜀)
  const prevCount = prevMap.size;
  const dropRatio = prevCount > 0 ? (prevCount - uniqueProducts.length) / prevCount : 0;
  let guardTripped = false; // [수정13] 이번 회차가 "덜 수집된 회차"인지 기억

  if (prevCount === 0) {
    console.log('   [안내] 직전 기록이 없어 품절 판정은 다음 회차부터 합니다.');
  } else if (dropRatio > DROP_GUARD_RATIO) {
    console.log(
      `   [주의] 상품 수가 직전 ${prevCount}개 → ${uniqueProducts.length}개로 크게 줄어` +
      ` 수집 실패로 보고 품절 판정을 건너뜁니다.`
    );
    guardTripped = true;
  } else {
    const disappeared = Array.from(prevMap.entries()).filter(
      ([code]) => !currentCodes.has(code) && !missingMap.has(code)
    );

    for (const [code, prev] of disappeared) {
      const reason = await classifyMissing(page, code, browserCache); // [수정16] 크롬 수집 결과 우선
      const entry = {
        name: prev.name || code,
        date: stamp.date,
        time: stamp.time,
        reason,
        like: prev.like,
      };
      missingMap.set(code, entry);
      console.log(`   - ${code} ${entry.name} -> ${reason}`);

      if (reason === '전체품절') soldOut.push({ code, ...entry });
      else needCheck.push({ code, ...entry });
    }
    if (disappeared.length === 0) console.log('   -> 새로 사라진 상품 없음');
  }

  // 오래된 추적 항목 정리
  for (const [code, m] of Array.from(missingMap.entries())) {
    const days = daysBetween(m.date, stamp.date);
    if (days !== null && days > MISSING_KEEP_DAYS) {
      missingMap.delete(code);
      console.log(`   - ${code} ${m.name}: ${MISSING_KEEP_DAYS}일 경과로 추적 종료`);
    }
  }

  await browser.close();

  // ─── 시트 기록 ──────────────────────────────────────────
  console.log('[5/5] 구글시트에 기록 중...');

  // 모든 정상 수집 상품의 30분 단위 기록을 누적. 알림 기준 50명은 별도로 적용.
  // [수정63] SALES_FLOW_ALERT=on 브랜드(키뮤어)는 50명 알림 대신 판매 흐름 알림
  const hot = SALES_FLOW ? [] : all.filter((p) => typeof p.viewers === 'number' && p.viewers >= VIEWER_THRESHOLD);
  const loggable = all.filter((p) => p.like !== null || p.viewers !== null);
  // [수정23] 30분 줄 I~AA: 크롬 수집(상세·누적) + 카테고리 순위. 크롬 값이 오래됐으면 빈칸.
  const extCodes = new Set(all.map((p) => p.code));
  const extras = []; // 브랜드 목록엔 없지만 크롬이 수집한 상품 (알림 OFF·품절 감시만 하는 상품 등)
  for (const [code, c] of browserCache) {
    if (extCodes.has(code) || !isFresh(c) || !c.stock?.detail) continue;
    const comp = competitors.get(code); // [수정25]
    extras.push({ code, name: (comp && comp.name) || c.stock.detail.goodsNm || '', kind: comp ? KIND_COMP : KIND_OURS,
      season: (comp && comp.season) || seasonOfCode.get(code) || VIEWER_SEASONS[0].season,
      viewers: numOrNull(c.viewers), like: null, delta: null, todayDelta: null, date: stamp.date, time: stamp.time });
  }
  if (extras.length) {
    const extraLikes = await fetchLikes(extras.map((p) => p.code));
    for (const p of extras) p.like = extraLikes.has(p.code) ? extraLikes.get(p.code) : null;
  }
  const detailOf = (code) => { const c = browserCache.get(code); return c && isFresh(c) && c.stock?.detail ? c.stock : null; };
  const rankCats = [...new Set([...all, ...extras].map((p) => detailOf(p.code)?.detail?.category?.code).filter(Boolean))];
  let logRanks = new Map();
  try { logRanks = rankCats.length ? await fetchCategoryRanks(rankCats) : new Map(); } catch (e) { console.warn(`[경고] 카테고리 순위 실패: ${e.message}`); }
  const prevBuy = await lastPurchases(sheets, VIEWER_SEASONS.map(({ season }) => seasonLogSheet(season)), stamp.date); // [수정40] [수정47]
  const ext = (p) => {
    const st = detailOf(p.code);
    const kind = p.kind || KIND_OURS, isComp = kind === KIND_COMP;
    if (!st) return [kind, '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', promoNames(promos, p.code, p.season, promoAtNow, isComp), '', '', '', '', ''];
    const d = st.detail, s = st.stat || {}, v = (x) => (x === null || x === undefined ? '' : x);
    const cat = d.category?.code;
    return [kind, v(d.goodsSaleType), v(s.purchaseTotal), v(s.pageViewTotal),
      v(d.price?.normal), v(d.price?.sale), v(d.price?.discountRate), v(d.price?.final),
      (d.labels || []).join('·'), v(d.review?.count), v(d.review?.score),
      v(d.delivery?.type), v(d.delivery?.release), v(d.delivery?.arrival),
      d.soonOutOfStock === undefined ? '' : (d.soonOutOfStock ? 'Y' : ''),
      v(d.category?.name), v(cat), cat && logRanks.has(cat) ? (logRanks.get(cat).get(String(p.code)) ?? '') : '',
      withMusinsaEvents(promoNames(promos, p.code, p.season, promoAtNow, isComp), d), // [수정24] 우리행사 + [수정28] 무신사 행사 딱지
      ...catBrandCols(d), // [수정26] 대분류·중분류·소분류·브랜드
      prevBuy.has(String(p.code)) ? dailyDiff(numOrNull(s.purchaseTotal), prevBuy.get(String(p.code)), true) : '']; // [수정40]
  };
  const toRow = (p) => [
    p.code, p.name, p.date, p.time, p.viewers,
    p.like ?? '', p.delta ?? '', p.todayDelta ?? '', ...ext(p),
  ];
  const logRows = [...loggable, ...extras].map(toRow);
  // [수정41] 슬랙 알림에 붙일 상품별 추가 정보 (30분 판매·가격·행사·카테고리 순위·품절임박)
  const alertInfo = new Map();
  for (const p of [...all, ...extras]) {
    const st = detailOf(p.code);
    if (!st) continue;
    const d = st.detail, s = st.stat || {}, cat = d.category?.code, code = String(p.code);
    alertInfo.set(code, {
      buy30: prevBuy.has(code) ? dailyDiff(numOrNull(s.purchaseTotal), prevBuy.get(code), true) : '',
      final: numOrNull(d.price?.final), rate: numOrNull(d.price?.discountRate),
      events: withMusinsaEvents(promoNames(promos, p.code, p.season, promoAtNow, p.kind === KIND_COMP), d),
      catName: d.category?.name || '', rank: cat && logRanks.has(cat) ? (logRanks.get(cat).get(code) ?? '') : '',
      soon: !!d.soonOutOfStock, day: '',
      soonNew: !!d.soonOutOfStock && prevBuy.soon.has(code) && !prevBuy.soon.get(code), // [수정41] 이번에 새로 뜬 품절임박
    });
  }

  // [수정4] 시즌별 탭에 나눠서 append (26FW 상품은 26FW_30분기록으로)
  if (logRows.length > 0) {
    for (const { season } of VIEWER_SEASONS) {
      const rows = [...loggable, ...extras].filter((p) => p.season === season).map(toRow);
      if (rows.length) await appendLog(sheets, rows, seasonLogSheet(season));
      if (rows.length && await mirrorLogToRaw(sheets, season, rows)) await trimLogTab(sheets, season, stamp.date); // [수정44] [수정50]
    }
  } else console.log('   -> 정상 수집된 좋아요/보는 사람 수가 없어 기록을 건너뜁니다.');
  console.log(`[진단] 좋아요 수집 ${all.filter(p => p.like !== null).length}개 / 기록 신규 ${logRows.length}행`);

  // [수정13] 덜 수집된 회차에는 이번에 못 본 상품의 직전 값도 스냅샷에 그대로 남깁니다.
  //   예전에는 못 본 상품이 스냅샷에서 지워져서, 다음 회차에 그 상품이 실제로 사라져도
  //   "사라짐" 판정을 못 하고 '오늘 00시 좋아요' 기준값도 초기화됐습니다.
  const carried = guardTripped
    ? Array.from(prevMap.entries()).filter(([code]) => !currentCodes.has(code)).map(([code, p]) => ({
      code, name: p.name, date: p.date, time: '', like: p.like, prevLike: null, delta: null,
      todayBase: p.todayBase, todayDelta: null, viewers: null,
    }))
    : [];
  if (carried.length) console.log(`   [안내] 덜 수집된 회차: 못 본 상품 ${carried.length}개의 직전 값을 스냅샷에 유지`);
  if (all.some(p => p.like !== null)) await writeSnapshot(sheets, [...all, ...carried]);
  else console.warn('[경고] 좋아요 API 데이터 0개: 기존 좋아요 스냅샷 보존');
  await writeMissing(sheets, missingMap);
  // [수정17] 누적 구매수·누적 조회수 하루 기록 (실패해도 아래 알림은 계속)
  const seasonOfAll = new Map([...all, ...extras].map((p) => [p.code, p.season]));
  const kindOfCode = (code) => (competitors.has(code) && !extCodes.has(code) ? KIND_COMP : KIND_OURS); // [수정25]
  try { const daySales = await writeSalesDaily(sheets, [...all, ...extras], browserCache /* [수정43] 알림 OFF·타사 상품 좋아요도 */, stamp, (code) => promoNames(promos, code, seasonOfAll.get(code) || seasonOfCode.get(code) || '', promoAtNow, kindOfCode(code) === KIND_COMP), kindOfCode, prevBuy.firstToday);
    for (const [code, v] of daySales || []) if (alertInfo.has(code)) alertInfo.get(code).day = v;
    await mirrorSalesToRaw(sheets, VIEWER_SEASONS[0].season, daySales.rows, stamp.date); } // [수정44]
  catch (e) { console.warn(`[경고] '${SALES_SHEET}' 기록 실패: ${e.message}`); }
  const compGroups = await writeCompareTab(sheets, competitors, [...all, ...extras], alertInfo, detailOf, stamp); // [수정45]
  await competitorSlack(sheets, competitors, compGroups, [...all, ...extras], alertInfo, detailOf, stamp); // [수정61]
  await salesFlowSlack(sheets, compGroups, stamp); // [수정63]
  await updateTabGuide(sheets); // [수정46]
  // [수정29] 무신사 행사 딱지 시작·종료 시각 → '우리행사' 탭
  try {
    const evItems = [...all, ...extras].map((p) => ({ p, st: detailOf(p.code) })).filter((x) => x.st)
      .map(({ p, st }) => ({ code: p.code, name: p.name || st.detail.goodsNm || '', season: p.season || '', labels: st.detail.labels || [], labelInfo: st.detail.labelInfo }));
    await syncMusinsaEvents(sheets, evItems, stamp);
  } catch (e) { console.warn(`[경고] 무신사 행사 기간 기록 실패: ${e.message}`); }
  await arrangeTabs(sheets); // [수정54]
  // [수정36] 사람이 확인해야 할 것 → 다음 보는사람/품절 슬랙 알림에 '확인 요청'으로 붙임
  let review = { lines: [], markSent: async () => {} };
  try {
    const items = [...all, ...extras].map((p) => detailOf(p.code)).filter(Boolean).map((st) => st.detail);
    review = await collectReviewItems(sheets, items, browserCache, stamp);
  } catch (e) { console.warn(`[경고] 확인 요청 점검 실패: ${e.message}`); }

  // 보는인원은 기준 미달이지만 좋아요가 확 붙은 상품
  const spikes = all.filter(
    (p) => p.delta !== null && p.delta >= LIKE_SPIKE_THRESHOLD && !hot.includes(p)
  );

  if (hot.length > 0) {
    const totalViewers = hot.reduce((sum, h) => sum + h.viewers, 0);
    console.log(`\n🔥 ${VIEWER_THRESHOLD}명 이상 보는 상품 ${hot.length}개 · 합계 ${totalViewers}명`);
  } else {
    console.log(`\n${VIEWER_THRESHOLD}명 이상 보는 상품 없음`);
  }
  if (spikes.length > 0) console.log(`💗 좋아요 급등 상품 ${spikes.length}개`);
  if (soldOut.length > 0) console.log(`🚨 전체 품절로 내려감 ${soldOut.length}개`);
  if (needCheck.length > 0) console.log(`⚠️ 사유 확인 필요 ${needCheck.length}개`);
  if (returned.length > 0) console.log(`↩️ 다시 올라옴 ${returned.length}개`);

  // [수정3] 상품등록 D열/시즌설정 읽기 (읽기만 하고 절대 쓰지 않음)
  const watch = await readWatchStatus(sheets);
  // [수정41] 판매 급등(30분 구매 증가 ≥ 기준) / 품절임박 새로 뜸 — 코드그라피 상품만 (타사브랜드는 기록만)
  const ours = (code) => !(competitors.has(code) && !extCodes.has(code));
  const nameOfAny = new Map([...all, ...extras].map((p) => [String(p.code), p.name]));
  const salesSpikes = [...alertInfo.entries()]
    .filter(([code, x]) => ours(code) && typeof x.buy30 === 'number' && x.buy30 >= SALES_SPIKE_THRESHOLD)
    .map(([code, x]) => ({ code, name: nameOfAny.get(code) || code, buy30: x.buy30 }));
  const soonNew = [...alertInfo.entries()].filter(([code, x]) => ours(code) && x.soonNew)
    .map(([code]) => ({ code, name: nameOfAny.get(code) || code }));
  if (salesSpikes.length) console.log(`🛒 판매 급등 ${salesSpikes.length}개`);
  if (soonNew.length) console.log(`⏳ 품절임박 새로 뜸 ${soonNew.length}개`);
  await sendSlackAlert({ hot, spikes, soldOut, needCheck, returned, stamp, watch, review, info: alertInfo, salesSpikes, soonNew });
}

// ─────────────────────────────────────────────────────────
// [수정17] 누적 구매수·누적 조회수 → '일별_판매조회' 탭 (2026-12-08, [수정20]에서 '누적_구매조회'에서 이름 변경)
//   크롬 수집기(v1.1.0~)가 상품 상세와 함께 /stat 을 받아
//   '브라우저_수집' D열 JSON 안의 stat: { purchaseTotal, pageViewTotal } 로 넣어 줍니다.
//   상품·날짜마다 한 줄. 같은 날에는 30분마다 그 줄을 최신 값으로 덮어씁니다
//   (그래서 하루가 끝나면 그 줄 = 그날 마지막 값).
//   하루 판매 = 오늘 누적 구매 − 직전 기록일 누적 구매 (하루 조회도 같은 방식)
//     · 무신사는 누적 구매가 적으면(약 50개 미만) 0 으로 숨김 → '숨김'
//     · 0 → 숫자로 바뀐 날은 공개된 것이지 판매가 아님 → '공개'
//   50분 넘은 크롬 수집 값은 쓰지 않습니다 (다른 기록과 같은 규칙).
//   [수정19] 수집기 v1.2.0부터 같은 줄에 가격·딱지·리뷰·배송·카테고리와
//   세부 카테고리 실시간 순위(TOP100, 밖이면 빈칸)도 같이 적습니다. (그날 마지막 값)
// ─────────────────────────────────────────────────────────
const SALES_SHEET = '일별_판매조회';
const OLD_SALES_SHEET = '누적_구매조회'; // [수정20] 옛 이름
const SALES_HEADER = [
  '날짜', '상품번호', '상품명', '누적 구매수', '누적 조회수', '하루 판매', '하루 조회', '마지막 확인',
  '정가', '판매가', '할인율', '최종가', '딱지', '리뷰수', '평점', '배송', '출고 예정', '도착 예정', '품절임박',
  '카테고리', '카테고리 순위',
  '카테고리 코드', '행사', // [수정23] [수정47] '우리행사' → '행사'
  '구분', // [수정25] 우리/경쟁
  '대분류', '중분류', '소분류', '브랜드', // [수정26]
  // [수정39] 민혁님 일별요약 항목: 그날 30분 회차를 모아 계산 (같은 크롬 수집 회차는 한 번만 셈)
  '보는 사람 최대', '하루 끝 좋아요', '품절·판매중지 칸 수', '잰 칸 수', '마지막 크롬 수집',
];
const SALES_LAST_COL = colLetter(SALES_HEADER.length); // AG (33칸)
const SALES_IX = Object.fromEntries(SALES_HEADER.map((h, i) => [h, i]));

// [수정39] 오늘 줄에 이미 적힌 값과 이번 회차를 합쳐 하루 요약 칸 계산.
//   같은 크롬 수집 회차(수동 실행 등)는 칸 수를 두 번 세지 않음.
function dailyAgg(old, f) {
  const g = (h) => (old ? old[SALES_IX[h]] : '');
  const n = (x) => (x === '' || x === null || x === undefined || !Number.isFinite(Number(x)) ? null : Number(x));
  const oldMax = n(g('보는 사람 최대'));
  const max = f.viewers === null ? oldMax : (oldMax === null ? f.viewers : Math.max(oldMax, f.viewers));
  const like = f.like !== null ? f.like : n(g('하루 끝 좋아요'));
  let sold = n(g('품절·판매중지 칸 수')) || 0;
  let seen = n(g('잰 칸 수')) || 0;
  const lastT = String(g('마지막 크롬 수집') || '');
  if (f.t && f.t !== lastT) { seen++; if (f.soldOut) sold++; }
  return [max ?? '', like ?? '', sold, seen, f.t || lastT];
}

function dailyDiff(cur, prev, hideZero) {
  if (cur === null || prev === null) return '';
  if (hideZero && cur === 0) return '숨김';
  if (hideZero && prev === 0) return '공개';
  return cur - prev;
}

// [수정19] 세부 카테고리 실시간 랭킹 (전체 탭 199, TOP100) → Map(카테고리코드 → Map(상품번호 → 순위))
//   랭킹 API는 서버에서도 열려 있어 크롬 없이 바로 부릅니다. 실패하면 그 카테고리만 빈칸.
const categoryRankCache = new Map(); // [수정23] 한 실행에서 같은 카테고리는 한 번만 부름
async function fetchCategoryRanks(codes) {
  const out = new Map();
  for (const code of codes) {
    if (categoryRankCache.has(code)) { const c = categoryRankCache.get(code); if (c) out.set(code, c); continue; }
    categoryRankCache.set(code, null);
    try {
      const url = 'https://api.musinsa.com/api2/hm/v5/pans/ranking/sections/199' +
        `?storeCode=musinsa&gf=A&ageBand=AGE_BAND_ALL&period=REALTIME&categoryCode=${encodeURIComponent(code)}`;
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        },
      });
      if (!res.ok) { console.log(`   [경고] 카테고리 ${code} 랭킹 ${res.status}`); continue; }
      const ranks = new Map();
      const walk = (o) => {
        if (Array.isArray(o)) return o.forEach(walk);
        if (!o || typeof o !== 'object') return;
        const id = o.onClickLike?.productId; // 응답 모양이 자주 바뀌어서 {rank, productId} 짝을 훑어서 찾음
        if (typeof o.rank === 'number' && id) ranks.set(String(id), o.rank);
        Object.values(o).forEach(walk);
      };
      walk(await res.json());
      out.set(code, ranks);
      categoryRankCache.set(code, ranks);
    } catch (e) {
      console.log(`   [경고] 카테고리 ${code} 랭킹 실패: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return out;
}

// ─────────────────────────────────────────────────────────
// [수정24] '우리행사' 탭 (2026-12-09): 사람이 행사 기간·대상을 적으면,
//   기록할 때마다 그 시각에 걸린 행사명을 30분 기록·일별 기록의 '우리행사' 칸에 찍음.
//   대상 상품코드가 비어 있으면 그 시즌 전체(시즌도 비면 전 상품). 날짜만 적은 종료일은 그날 끝까지.
// ─────────────────────────────────────────────────────────
const PROMO_SHEET = '행사 체크'; // [수정37] 사용자 요청으로 '우리행사' → '행사 체크' (옛 탭은 이름만 바꿈)
const OLD_PROMO_SHEET = '우리행사';
const PROMO_HEADER = ['행사명', '시작일시', '종료일시', '시즌', '대상 상품코드', '내용', '메모'];
async function readPromos(sheets) {
  try {
    // [수정37] 옛 이름 '우리행사' 탭이 있으면 '행사 체크'로 이름만 변경 (내용 그대로)
    const pm = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
    const titles = (pm.data.sheets || []).map((x) => x.properties);
    const oldTab = titles.find((x) => x.title === OLD_PROMO_SHEET);
    if (oldTab && !titles.some((x) => x.title === PROMO_SHEET)) {
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ updateSheetProperties: { properties: { sheetId: oldTab.sheetId, title: PROMO_SHEET }, fields: 'title' } }] } });
      console.log(`   [안내] '${OLD_PROMO_SHEET}' 탭 이름을 '${PROMO_SHEET}'(으)로 변경`);
    }
    await ensureSheets(sheets, [PROMO_SHEET]);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${PROMO_SHEET}'!A1:G`, valueRenderOption: 'UNFORMATTED_VALUE' });
    const rows = res.data.values || [];
    if (!rows.length || !rows[0].some((v) => String(v).trim())) {
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${PROMO_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values: [PROMO_HEADER] } });
      console.log(`   [안내] '${PROMO_SHEET}' 탭 제목줄 추가`);
      return [];
    }
    // 시트 날짜(일련번호, 한국시간 기준) → ms. 글자로 적은 날짜도 받음.
    const toMs = (v, isEnd) => {
      if (typeof v === 'number') {
        const ms = Math.round((v - 25569) * 86400000) - 9 * 3600000;
        return isEnd && Number.isInteger(v) ? ms + 86400000 - 1 : ms;
      }
      const t = String(v || '').trim();
      if (!t) return null;
      const dateOnly = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(t);
      const ms = Date.parse(t.replace(/[./]/g, '-').replace(' ', 'T') + (dateOnly ? 'T00:00:00+09:00' : (/[zZ+]/.test(t.slice(10)) ? '' : '+09:00')));
      if (!Number.isFinite(ms)) return null;
      return isEnd && dateOnly ? ms + 86400000 - 1 : ms;
    };
    const promos = [];
    for (const r of rows.slice(1)) {
      const name = String(r[0] || '').trim();
      if (!name) continue;
      if (String(r[6] || '').trim().startsWith(AUTO_EVENT_MARK)) continue; // [수정29] 자동 기록 줄은 딱지에서 바로 반영하므로 건너뜀
      const codes = String(r[4] ?? '').split(/[\s,]+/).map((x) => x.trim()).filter((x) => /^\d{5,}$/.test(x));
      promos.push({ name, start: toMs(r[1], false), end: toMs(r[2], true), season: String(r[3] || '').trim().toUpperCase(), codes: codes.length ? new Set(codes) : null });
    }
    console.log(`[진단] 행사 체크 ${promos.length}개 읽음`);
    return promos;
  } catch (e) {
    console.warn(`[경고] '${PROMO_SHEET}' 읽기 실패 (행사 칸은 빈칸): ${e.message}`);
    return [];
  }
}
// [수정37] '경쟁상품' 브랜드(C)·상품명(D)이 비어 있으면 크롬 수집 상세값으로 채움 (수집기 v1.3.0~ 브랜드)
async function fillCompetitorInfo(sheets, cache) {
  try {
    const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_SHEET}'!A2:D` })).data.values || [];
    const data = [];
    rows.forEach((r, i) => {
      const code = String(r[0] || '').trim();
      const c = cache.get(code);
      const d = c && c.stock && c.stock.detail;
      if (!/^\d{5,}$/.test(code) || !d) return;
      if (!String(r[2] || '').trim() && d.brand && d.brand.name) data.push({ range: `'${COMP_SHEET}'!C${i + 2}`, values: [[d.brand.name]] });
      if (!String(r[3] || '').trim() && d.goodsNm) data.push({ range: `'${COMP_SHEET}'!D${i + 2}`, values: [[d.goodsNm]] });
    });
    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
      console.log(`   [안내] '${COMP_SHEET}' 브랜드·상품명 빈칸 ${data.length}개 자동 채움`);
    }
  } catch (e) { console.warn(`[경고] 경쟁상품 브랜드·상품명 채우기 실패: ${e.message}`); }
}
// [수정31] '경쟁상품' B열·'우리행사' D열(시즌)에 '시즌설정' 탭 A열 목록 드롭다운 (새 시즌 추가하면 자동 반영)
async function ensureSeasonDropdowns(sheets) {
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
    const idOf = (t) => (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === t)?.sheetId;
    const rule = { condition: { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: "='시즌설정'!$A$2:$A" }] }, showCustomUi: true, strict: false };
    const requests = [[COMP_SHEET, 1], [PROMO_SHEET, 3]]
      .filter(([t]) => idOf(t) !== undefined)
      .map(([t, c]) => ({ setDataValidation: { range: { sheetId: idOf(t), startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, rule } }));
    if (idOf('시즌설정') === undefined) requests.length = 0;
    // [수정32] 사람이 채우는 칸만 제목에 색칠: 주황=꼭 채움, 연노랑=필요할 때만. 제목 셀에 메모로 설명.
    const MUST = { red: 0.976, green: 0.796, blue: 0.612 }, OPT = { red: 1, green: 0.949, blue: 0.8 };
    const guide = {
      // [수정37] 색은 사람이 손으로 넣는 칸에만. '자동' 칸은 색 없음.
      [COMP_SHEET]: [['꼭', '경쟁 상품의 무신사 상품번호 (주소 끝 숫자)'], ['꼭', '이 상품을 볼 시즌 (드롭다운)'], ['자동', '비워 두면 무신사 브랜드명이 자동으로 들어감'], ['자동', '비워 두면 무신사 상품명이 자동으로 들어감'],
        ['선택', '같이 비교할 우리 상품번호 (쉼표로 여러 개)'], ['자동', '비워 두면 코드를 넣은 날짜가 자동으로 들어감 (미래 날짜를 적으면 그날부터 수집)'], ['선택', '이 날짜까지만 수집 (비우면 계속)'], ['선택', 'OFF면 수집 멈춤 (비우면 ON)'], ['선택', '보는 이유 (드롭다운)'], ['선택', '자유 메모'], ['선택', '같이 비교할 우리 상품 카테고리 (드롭다운). 고르면 그 카테고리의 우리 상품 전부와 비교. 상품코드(E열)와 같이 써도 됨']],
      [PROMO_SHEET]: [['자동', '무신사 행사 딱지 이름'], ['자동', '딱지를 처음 확인한 회차'], ['자동', '딱지가 사라진 것을 확인한 회차 (진행 중이면 빈칸)'], ['자동', '시즌'],
        ['자동', '상품번호'], ['자동', '상품명'], ['자동', '시작·종료 시각이 정해진 사유']],
    };
    for (const [t, cols] of Object.entries(guide)) {
      const sid = idOf(t);
      if (sid === undefined) continue;
      cols.forEach(([kind, note], c) => requests.push({ updateCells: {
        range: { sheetId: sid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: c, endColumnIndex: c + 1 },
        rows: [{ values: [{ note: `${kind === '꼭' ? '[꼭 채우기]' : kind === '자동' ? '[자동]' : '[필요할 때만]'} ${note}`, userEnteredFormat: { backgroundColor: kind === '꼭' ? MUST : kind === '자동' ? { red: 1, green: 1, blue: 1 } : OPT, textFormat: { bold: true } } }] }],
        fields: 'note,userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold' } }));
    }
    if (requests.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests } });
  } catch (e) { console.warn(`[경고] 시즌 드롭다운 설정 실패: ${e.message}`); }
}
// [수정36] 확인 요청 모음
//   ① 처음 보는 무신사 딱지: '딱지_목록' 탭(숨김)에 이름·색·판정·처음 본 시각을 남기고, 아직 안 알린 것만 확인 요청
//   ② 크롬 수집 데이터 형식 이상(detail 없음): 다른 수집 스크립트가 돌고 있을 때 생김
const LABEL_SHEET = '딱지_목록';
const LABEL_HEADER = ['딱지', '코드', '색', '판정', '처음 본 시각', '확인 요청 보냄'];
async function collectReviewItems(sheets, details, cache, stamp) {
  const lines = [];
  const now = `${stamp.date} ${stamp.time}`;
  await ensureSheets(sheets, [LABEL_SHEET]);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${LABEL_SHEET}'!A1:F` });
  const rows = res.data.values || [];
  if (!rows.length) {
    await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${LABEL_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values: [LABEL_HEADER] } });
    try {
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
      const sid = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === LABEL_SHEET)?.sheetId;
      if (sid !== undefined) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ updateSheetProperties: { properties: { sheetId: sid, hidden: true }, fields: 'hidden' } }] } });
    } catch (e) { /* 숨기기 실패는 무시 */ }
  }
  const known = new Map(rows.slice(1).map((r, i) => [String(r[0] || '').trim(), { row: i + 2, sent: String(r[5] || '').trim() }]));
  // 이번에 본 딱지
  const seen = new Map();
  for (const d of details) {
    const info = Array.isArray(d.labelInfo) && d.labelInfo.length ? d.labelInfo : (d.labels || []).map((n) => ({ name: n, code: '', bg: null }));
    for (const x of info) { const n = String(x.name || '').trim(); if (n && !seen.has(n)) seen.set(n, x); }
  }
  const firstRun = rows.length <= 1; // 처음 만드는 날은 지금 붙어 있는 딱지를 기준으로 삼고 알리지 않음
  const appends = [];
  const colorFills = []; // [수정47] 예전에 색 없이 적힌 딱지는 색이 보이면 C열만 채움 (판정은 그대로)
  const colorOf = new Map(rows.slice(1).map((r, i) => [String(r[0] || '').trim(), { row: i + 2, bg: String(r[2] || '').trim() }]));
  for (const [n, x] of seen) {
    if (known.has(n)) {
      const c = colorOf.get(n), bg = String(x.bg || '').trim();
      if (c && !c.bg && bg) colorFills.push({ range: `'${LABEL_SHEET}'!C${c.row}`, values: [[bg]] });
      continue;
    }
    const hasColor = x.bg === null ? null : !!String(x.bg || '').trim();
    const judged = hasColor === null ? (NON_EVENT_LABELS.includes(n) ? '행사 아님' : '행사') : (hasColor ? '행사' : '행사 아님');
    appends.push([n, x.code || '', x.bg || '', judged, now, firstRun ? '기준(알림 안 함)' : '']);
    if (!firstRun) known.set(n, { row: null, sent: '' });
  }
  if (colorFills.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data: colorFills } });
  if (appends.length) await sheets.spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID, range: `'${LABEL_SHEET}'!A:F`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: appends } });
  // 아직 안 알린 새 딱지 (지금 append한 것 포함)
  const after = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${LABEL_SHEET}'!A1:F` })).data.values || [];
  const pendingRows = [];
  after.slice(1).forEach((r, i) => {
    if (String(r[0] || '').trim() && !String(r[5] || '').trim()) {
      pendingRows.push(i + 2);
      lines.push(`새 무신사 딱지 *'${r[0]}'* — '${r[3]}'(으)로 처리함 (색: ${r[2] || '없음'}). ${r[3] === '행사' ? "'행사' 칸과 '행사 체크' 탭에 기록 중" : '행사 기록에서 뺌'}. 틀리면 알려 주세요.`);
    }
  });
  // ② 형식 이상
  let odd = 0;
  for (const c of cache.values()) if (isFresh(c) && c.stock && typeof c.stock === 'object' && !c.stock.error && !c.stock.gone && !c.stock.detail) odd++;
  if (odd) lines.push(`크롬 수집 데이터 ${odd}개가 다른 형식이에요(detail 없음). 다른 크롬에 옛 수집 스크립트가 켜져 있는지 확인해 주세요.`);
  if (lines.length) console.log(`[진단] 확인 요청 ${lines.length}건 (다음 슬랙 알림에 붙임)`);
  return {
    lines,
    markSent: async () => {
      if (!pendingRows.length) return;
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW',
        data: pendingRows.map((r) => ({ range: `'${LABEL_SHEET}'!F${r}`, values: [[now]] })) } });
    },
  };
}
// [수정29] 무신사 행사 딱지(결산 빅세일 등)가 붙은 시각·사라진 시각을 '우리행사' 탭에 자동 기록.
//   상품·행사마다 한 줄. 붙어 있는 동안은 종료일시 빈칸, 딱지가 사라진 회차에 종료일시를 채움.
//   이번 회차에 크롬 수집 값이 없는 상품은 종료로 보지 않음(수집 누락으로 잘못 닫히지 않게).
const AUTO_EVENT_MARK = '자동: 무신사 딱지'; // 메모(G열)가 이 글자로 시작하면 자동 줄
// [수정30] 메모에 시작·종료 시각이 정해진 사유를 같이 적음
const AUTO_EVENT_MEMO_START = `${AUTO_EVENT_MARK} — 시작: 30분 기록에서 딱지를 처음 확인한 회차 (그 전부터 진행 중이었을 수 있음)`;
const AUTO_EVENT_MEMO_END = ' / 종료: 딱지가 사라진 것을 처음 확인한 회차 (실제 종료는 직전 회차~이 시각 사이)';
async function syncMusinsaEvents(sheets, items, stamp) {
  if (!items.length) return;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${PROMO_SHEET}'!A2:G`, valueRenderOption: 'FORMATTED_VALUE' });
  const rows = res.data.values || [];
  const now = `${stamp.date} ${stamp.time}`;
  const seen = new Set(items.map((x) => String(x.code)));
  const current = new Map(); // "행사|코드" → item
  for (const it of items) {
    for (const ev of musinsaEventLabels(it.labels, it.labelInfo)) current.set(`${ev}|${it.code}`, it);
  }
  // 색 없는 딱지로 확인된 이름 (예전에 행사로 잘못 들어간 자동 줄 정리용)
  const nonEvent = new Set(items.flatMap((it) => (it.labelInfo || []).filter((x) => x && x.name && !String(x.bg || '').trim()).map((x) => String(x.name).trim())));
  const open = new Set();
  const updates = [];
  const clears = [];
  rows.forEach((r, i) => {
    if (!String(r[6] || '').trim().startsWith(AUTO_EVENT_MARK) || String(r[2] || '').trim()) return;
    // 나중에 제외 목록에 넣은 딱지(예: K-커넥트)의 자동 줄은 지움
    if (NON_EVENT_LABELS.includes(String(r[0] || '').trim()) || nonEvent.has(String(r[0] || '').trim())) { clears.push(`'${PROMO_SHEET}'!A${i + 2}:G${i + 2}`); return; }
    const key = `${String(r[0] || '').trim()}|${String(r[4] || '').trim()}`;
    open.add(key);
    if (!current.has(key) && seen.has(String(r[4] || '').trim())) {
      updates.push({ range: `'${PROMO_SHEET}'!C${i + 2}`, values: [[now]] });
      updates.push({ range: `'${PROMO_SHEET}'!G${i + 2}`, values: [[String(r[6] || '').trim() + AUTO_EVENT_MEMO_END]] });
    }
  });
  const appends = [];
  for (const [key, it] of current) {
    if (open.has(key)) continue;
    appends.push([key.split('|')[0], now, '', it.season || '', String(it.code), it.name || '', AUTO_EVENT_MEMO_START]);
  }
  if (updates.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data: updates } });
  if (clears.length) await sheets.spreadsheets.values.batchClear({ spreadsheetId: SPREADSHEET_ID, requestBody: { ranges: clears } });
  if (appends.length) await sheets.spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID, range: `'${PROMO_SHEET}'!A:G`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: appends } });
  console.log(`   -> '${PROMO_SHEET}' 무신사 행사 딱지: 새로 붙음 ${appends.length}줄 · 사라짐 ${updates.length / 2}줄`);
}
function promoNames(promos, code, season, atMs, isComp = false) {
  // 경쟁 상품은 대상 상품코드에 직접 적힌 행사만 (시즌 전체 행사는 우리 상품에만)
  return promos.filter((p) => (p.start === null || p.start <= atMs) && (p.end === null || atMs <= p.end)
    && (p.codes ? p.codes.has(String(code)) : (!isComp && (!p.season || p.season === season)))).map((p) => p.name).join('·');
}

// ─────────────────────────────────────────────────────────
// [수정25] '경쟁상품' 탭 (2026-12-09): 상품코드를 적으면 크롬 수집기가 같이 가져가고(Apps Script doGet),
//   30분 기록(구분=경쟁)·일별 기록에 쌓음. 슬랙·품절 현황(시즌 탭)에는 안 들어감.
//   수집 칸: OFF면 안 모음, 비워 두거나 ON이면 모음. 시작일·종료일이 있으면 그 기간만.
// ─────────────────────────────────────────────────────────
const COMP_SHEET = '경쟁상품';
const COMP_HEADER = ['상품코드', '시즌', '브랜드', '상품명', '비교할 우리 상품코드', '시작일', '종료일', '수집', '보는 이유', '메모', '비교할 우리 카테고리']; // [수정56] K열 추가
const COMP_REASONS = ['카테고리 경쟁', '가격 경쟁', '디자인 유사', '브랜드 벤치마크', '기타'];
async function readCompetitors(sheets) {
  const out = new Map();
  try {
    await ensureSheets(sheets, [COMP_SHEET]);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_SHEET}'!A1:K`, valueRenderOption: 'UNFORMATTED_VALUE' });
    const rows = res.data.values || [];
    // [수정56] 기존 탭에 K열 제목이 없으면 채움
    if (rows.length && rows[0].some((v) => String(v).trim()) && String(rows[0][10] ?? '').trim() !== COMP_HEADER[10]) {
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_SHEET}'!K1`, valueInputOption: 'RAW', requestBody: { values: [[COMP_HEADER[10]]] } });
    }
    if (!rows.length || !rows[0].some((v) => String(v).trim())) {
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values: [COMP_HEADER] } });
      // 수집 칸 ON/OFF, 보는 이유 드롭다운, 날짜 칸 날짜 형식
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
      const sid = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === COMP_SHEET)?.sheetId;
      if (sid !== undefined) {
        const range = (c) => ({ sheetId: sid, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 });
        await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [
          { setDataValidation: { range: range(7), rule: { condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'ON' }, { userEnteredValue: 'OFF' }] }, showCustomUi: true, strict: false } } },
          { setDataValidation: { range: range(8), rule: { condition: { type: 'ONE_OF_LIST', values: COMP_REASONS.map((v) => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } },
          { repeatCell: { range: { ...range(5), endColumnIndex: 7 }, cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'yyyy-mm-dd' } } }, fields: 'userEnteredFormat.numberFormat' } },
          { repeatCell: { range: { sheetId: sid, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } },
          { updateSheetProperties: { properties: { sheetId: sid, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
        ] } });
      }
      console.log(`   [안내] '${COMP_SHEET}' 탭 만듦 (제목·드롭다운)`);
      return out;
    }
    const day = (v, isEnd) => {
      if (typeof v === 'number') return Math.round((v - 25569) * 86400000) - 9 * 3600000 + (isEnd ? 86400000 - 1 : 0);
      const t = String(v || '').trim();
      if (!t) return null;
      const ms = Date.parse(t.replace(/[./]/g, '-').slice(0, 10) + 'T00:00:00+09:00');
      return Number.isFinite(ms) ? ms + (isEnd ? 86400000 - 1 : 0) : null;
    };
    const nowMs = currentTime().getTime();
    // [수정33] 시작일이 비어 있으면 코드를 처음 본 날(=추가한 날)로 자동 채움
    const today = new Date(nowMs + 9 * 3600000).toISOString().slice(0, 10);
    const fill = [];
    rows.slice(1).forEach((r, i) => {
      if (/^\d{5,}$/.test(String(r[0] ?? '').trim()) && String(r[5] ?? '').trim() === '') {
        fill.push({ range: `'${COMP_SHEET}'!F${i + 2}`, values: [[today]] });
        r[5] = today;
      }
    });
    if (fill.length) {
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data: fill } });
      console.log(`   [안내] '${COMP_SHEET}' 시작일 빈칸 ${fill.length}개를 오늘(${today})로 채움`);
    }
    for (const r of rows.slice(1)) {
      const code = String(r[0] ?? '').trim();
      if (!/^\d{5,}$/.test(code)) continue;
      if (r[7] === false || /^(false|off|n|no|아니오|x)$/i.test(String(r[7] ?? '').trim())) continue;
      const st = day(r[5], false), en = day(r[6], true);
      if ((st !== null && nowMs < st) || (en !== null && nowMs > en)) continue;
      out.set(code, { season: String(r[1] || '').trim().toUpperCase(), brand: String(r[2] || '').trim(), name: String(r[3] || '').trim(),
        compare: String(r[4] ?? '').split(/[^0-9]+/).filter((x) => x.length >= 5), reason: String(r[8] ?? '').trim(), // [수정45]
        compareWords: String(r[4] ?? '').split(/[,\n]/).map((x) => x.trim()).filter((x) => x && !/^\d+$/.test(x)), // [수정60] E열 글자(예: 코트) = 이름·카테고리에 그 말이 들어간 우리 상품
        compareCats: String(r[10] ?? '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean) }); // [수정56] K열 카테고리 (자동 묶음 없음)
    }
    console.log(`[진단] 경쟁상품 수집 대상 ${out.size}개`);
  } catch (e) {
    console.warn(`[경고] '${COMP_SHEET}' 읽기 실패: ${e.message}`);
  }
  return out;
}

// [수정46] '탭_안내' 탭을 코드가 매 회차 최신 내용으로 다시 씀 (새 탭·칸이 생겨도 따로 실행할 것 없음)
const TAB_GUIDE_SHEET = '탭_안내';
// [수정54] 탭 묶음: 순서·색·숨김을 이 목록 하나로 정함 (탭_안내 내용도 같은 순서)
//   ① 입력(주황) → ② 보기(초록) → ③ 기록(파랑) → ④ 코드 전용(회색, 숨김). 목록에 없는 탭은 맨 뒤에 그대로 둠.
const TAB_GROUPS = {
  guide: { label: '안내', color: { red: 0.4, green: 0.4, blue: 0.4 }, colorName: '진회색' },
  input: { label: '① 입력 (사람이 채움)', color: { red: 1, green: 0.6, blue: 0 }, colorName: '주황' },
  view: { label: '② 보기 (자동)', color: { red: 0.2, green: 0.66, blue: 0.33 }, colorName: '초록' },
  log: { label: '③ 기록 (자동)', color: { red: 0.26, green: 0.52, blue: 0.96 }, colorName: '파랑' },
  code: { label: '④ 코드 전용 (숨김)', color: { red: 0.75, green: 0.75, blue: 0.75 }, colorName: '회색 · 숨김' },
};
function tabLayout() {
  const S = VIEWER_SEASONS[0].season;
  const raw = `수집원본_${S}`;
  const otherSeasons = VIEWER_SEASONS.slice(1).map((x) => x.season);
  const rows = [
    ['guide', TAB_GUIDE_SHEET, '지금 보고 있는 안내 탭. 탭은 색으로 묶여 있어요: 주황=사람이 채우는 탭, 초록=지금 상태 보기, 파랑=쌓이는 기록, 숨김=코드 전용.'],
    ['input', '상품등록', `감시할 ${KIND_OURS} 상품 목록. A열 시즌 · B열 상품코드만 넣으면 돼요 (C열 상품명은 비워 두면 자동). 시즌이 ON이면 모두 수집·기록. D열 체크 = 슬랙 알림 ON/OFF (끄면 알림만 빠지고 기록은 계속). F열 체크 = 재고 5개 이하 알림, 시간 제한 없이 바로 (예약발송 상품은 비워 두기). G열부터 알림 볼 사이즈 체크.`],
    ['input', '시즌설정', '시즌별 ON/OFF. ON(B열 체크)인 시즌의 상품만 수집해요. 새 시즌은 줄만 추가하면 돼요. A열 시즌 이름은 상품등록·경쟁상품의 시즌 값과 같아야 해요.'],
    ['input', COMP_SHEET, `${KIND_COMP} 상품. 주황 칸(상품코드·시즌)만 넣으면 브랜드·상품명·시작일은 자동. E열에 비교할 우리 상품코드나 글자(예: 코트 → 이름·카테고리에 '코트'가 들어간 우리 상품 전부)를 넣거나 K열에서 우리 카테고리를 고르면(그 카테고리 우리 상품 전부) 경쟁_비교 탭에 나란히 보여요. H열 OFF면 수집 중지. ${COMPETITOR_SLACK ? '슬랙: 가격·할인·행사·30분 판매 급등·품절이 바뀌면 바로, 매일 오전 9시 하루 요약.' : '슬랙 알림은 없어요.'}`],
    ['view', S, `${S} 상품별 지금 판매 상태 · 품절 옵션 · 판매중 옵션 · 좋아요 · 보는 사람 수. 평일 9~18시 30분마다 갱신.`],
    ...otherSeasons.map((x) => ['view', x, `${x} 상품별 지금 판매 상태 (위와 같은 형식).`]),
    ['view', COMPARE_SHEET, `${KIND_COMP} 상품과 비교할 우리 상품을 묶어 보는 사람 · 좋아요 · 30분/오늘 판매 · 가격 · 행사 · 카테고리 순위 · 리뷰를 나란히. 30분마다 새로 씀.`],
    ['log', `${S}_30분기록`, `30분마다 상품별 한 줄: 보는 사람 · 좋아요 · 구분(${KIND_OURS}/${KIND_COMP}) · 판매 상태 · 누적 구매/조회 · 가격 · 딱지 · 리뷰 · 배송 · 카테고리/순위 · 행사 · 대/중/소분류 · 브랜드 · 구매 증가. 최근 ${TRIM_LOG_DAYS}일만 남고, 전체 기록은 드라이브의 '${raw}' 파일에 쌓여요.`],
    ...otherSeasons.map((x) => ['log', `${x}_30분기록`, `${x} 30분 기록 (위와 같은 형식).`]),
    ['log', SALES_SHEET, '상품·날짜별 한 줄: 누적 구매/조회 · 하루 판매/조회 · 가격 · 딱지 · 리뷰 · 배송 · 카테고리 순위 · 행사 · 구분 · 분류 · 브랜드 · 보는 사람 최대 · 하루 끝 좋아요 · 품절 칸 수. 같은 날은 30분마다 덮어씀.'],
    ['log', PROMO_SHEET, '무신사 행사 딱지(결산 빅세일 등)가 상품에 붙은 시각과 사라진 시각. 사람이 고칠 칸 없음.'],
    ['log', '품절_알림기록', '품절 · 재입고 · 판매 재개 · 삭제 같은 변동이 생겼을 때만 한 줄씩 추가되는 기록.'],
    ['log', '통합이력', '시즌 구분이 붙은 변동 이력 (시각 · 시즌 · 종류 · 상품 · 내용).'],
    ['code', BROWSER_SHEET, '중앙 노트북 크롬 수집기가 30분마다 통째로 덮어쓰는 원본 데이터.'],
    ['code', SNAPSHOT_SHEET, '상품별 직전 좋아요 값. 이름을 바꾸면 크롬 수집이 멈춰요.'],
    ['code', LABEL_SHEET, '지금까지 본 무신사 딱지와 행사 판정. 새 딱지는 슬랙 알림에 확인 요청으로 한 번 붙어요.'],
    ['code', MISSING_SHEET, '목록에서 사라진 상품. 비어 있으면 정상.'],
    ['code', '품절_상태저장', '상품별 직전 품절 상태 (다음 확인 때 비교용).'],
    ['code', '품절_대기알림', '알림 시간 밖에 생긴 품절 변동을 잠깐 모아 두는 곳.'],
    ...(process.env.SLACK_WEBHOOK_WATCHDOG ? [['code', WATCHDOG_SHEET, '크롬 수집 끊김 알림을 보냈는지 기억 (ok 또는 down:마지막 수집 시각).']] : []),
    ...(COMPETITOR_SLACK ? [['code', COMP_STATE_SHEET, '경쟁 상품의 직전 가격·할인·행사·품절 상태와 하루 요약 보낸 날짜 (변화 알림 비교용).']] : []),
  ];
  return { rows, raw };
}
function tabGuideRows() {
  const { rows, raw } = tabLayout();
  const out = [['묶음', '탭 이름', '설명', '탭 색']];
  let last = '';
  for (const [g, name, desc] of rows) {
    const G = TAB_GROUPS[g];
    out.push([G.label === last ? '' : G.label, name, desc, G.colorName]);
    last = G.label;
  }
  out.push(['', '', '', '']);
  out.push(['※', '', `탭 맨 위에 줄을 넣지 마세요 (코드가 1행을 제목줄로 읽어요). 숨김 탭은 지우거나 이름을 바꾸지 마세요. 전체 기록 원본: 드라이브의 '${raw}' (시즌마다 자동 생성). 이 안내와 탭 순서·색은 코드가 30분마다 다시 맞춰요.`, '']);
  return out;
}
// [수정54] 탭 순서·색·숨김 정리 + 탭_안내 서식. 빈 '시트1'은 지움. TAB_LAYOUT=off 면 안 함 (기본 on).
const TAB_LAYOUT = (process.env.TAB_LAYOUT || 'on').trim().toLowerCase(); // [수정54-보완] 코드그라피도 기본 켬
async function arrangeTabs(sheets) {
  if (TAB_LAYOUT !== 'on') return;
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title,index,hidden,tabColorStyle))' });
    const props = (meta.data.sheets || []).map((x) => x.properties);
    const byTitle = new Map(props.map((p) => [p.title, p]));
    const req = [];
    // 빈 기본 탭 삭제 (값이 하나도 없을 때만)
    for (const t of ['시트1', 'Sheet1']) {
      const p = byTitle.get(t);
      if (!p || props.length < 2) continue;
      const v = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${t}'!A1:Z50` });
      if (!(v.data.values || []).some((r) => r.some((c) => String(c).trim()))) { req.push({ deleteSheet: { sheetId: p.sheetId } }); byTitle.delete(t); }
    }
    const { rows } = tabLayout();
    let idx = 0;
    for (const [g, name] of rows) {
      const p = byTitle.get(name);
      if (!p) continue;
      const G = TAB_GROUPS[g];
      req.push({ updateSheetProperties: { properties: { sheetId: p.sheetId, index: idx++, hidden: g === 'code', tabColorStyle: { rgbColor: G.color } }, fields: 'index,hidden,tabColorStyle' } });
    }
    const gid = byTitle.get(TAB_GUIDE_SHEET)?.sheetId;
    if (gid !== undefined) {
      req.push(
        { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
        { repeatCell: { range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
        { repeatCell: { range: { sheetId: gid, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 2 }, cell: { userEnteredFormat: { textFormat: { bold: true }, verticalAlignment: 'TOP' } }, fields: 'userEnteredFormat(textFormat,verticalAlignment)' } },
        { repeatCell: { range: { sheetId: gid, startRowIndex: 1, startColumnIndex: 2, endColumnIndex: 4 }, cell: { userEnteredFormat: { wrapStrategy: 'WRAP', verticalAlignment: 'TOP' } }, fields: 'userEnteredFormat(wrapStrategy,verticalAlignment)' } },
        ...[[0, 170], [1, 140], [2, 640], [3, 90]].map(([c, px]) => ({ updateDimensionProperties: { range: { sheetId: gid, dimension: 'COLUMNS', startIndex: c, endIndex: c + 1 }, properties: { pixelSize: px }, fields: 'pixelSize' } })),
      );
    }
    if (req.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: req } });
    console.log(`   -> 탭 정리: ${idx}개 탭 순서·색·숨김 맞춤`);
  } catch (e) { console.warn(`[경고] 탭 정리 실패: ${e.message}`); }
}
async function updateTabGuide(sheets) {
  try {
    await ensureSheets(sheets, [TAB_GUIDE_SHEET]);
    await safeOverwrite(sheets, TAB_GUIDE_SHEET, 'D', tabGuideRows());
  } catch (e) { console.warn(`[경고] '${TAB_GUIDE_SHEET}' 갱신 실패: ${e.message}`); }
}

// [수정45] '경쟁_비교' 보기 탭: 경쟁상품 탭의 타사 상품과 '비교할 우리 상품코드'를 묶어 나란히 보여줌.
//   매 회차 통째로 다시 씀 (사람이 입력하는 탭 아님). 묶음 사이 빈 줄.
const COMPARE_SHEET = '경쟁_비교';
const COMPARE_HEADER = ['묶음', '구분', '브랜드', '상품코드', '상품명', '보는 사람', '좋아요', '30분 판매', '오늘 판매', '누적 구매수',
  '최종가', '할인율', '행사', '카테고리', '카테고리 순위', '리뷰수', '평점', '보는 이유', '갱신'];
async function writeCompareTab(sheets, competitors, items, info, detailOf, stamp) {
  const groups = new Map(); // [수정61] 경쟁 코드 → { ours: 우리 상품코드 목록, why: 묶은 이유 }
  try {
    if (!competitors.size) return groups;
    const itemOf = new Map(items.map((p) => [String(p.code), p]));
    const v = (x) => (x === null || x === undefined ? '' : x);
    const rowFor = (group, code, kind, reason) => {
      const p = itemOf.get(code) || {}, x = info.get(code) || {}, st = detailOf(code), d = st?.detail || {}, s = st?.stat || {};
      return [group, kind, d.brand?.name || p.brand || '', code, p.name || d.goodsNm || '', v(p.viewers), v(p.like),
        v(x.buy30), v(x.day), v(s.purchaseTotal), v(x.final), v(x.rate), v(x.events), v(x.catName), v(x.rank),
        v(d.review?.count), v(d.review?.score), reason, `${stamp.date} ${stamp.time}`];
    };
    // [수정56] 비교할 우리 상품 = E열 상품코드 + K열에서 고른 카테고리의 우리 상품 전부 (자동 묶음은 안 함)
    const catLabel = (code) => { const c = detailOf(code)?.detail?.category || {}; const a = c.d1Name || '', b = c.d2Name || c.name || ''; return a && b ? `${a} > ${b}` : (b || a); };
    const ourCodes = items.map((p) => String(p.code)).filter((x) => !competitors.has(x));
    const ourCats = [...new Set(ourCodes.map(catLabel).filter(Boolean))].sort();
    try { // K열 드롭다운 = 지금 우리 상품에 있는 카테고리 목록 (매 회차 갱신)
      if (ourCats.length) {
        const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID, fields: 'sheets(properties(sheetId,title))' });
        const sid = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === COMP_SHEET)?.sheetId;
        if (sid !== undefined) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [
          { setDataValidation: { range: { sheetId: sid, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: 10, endColumnIndex: 11 }, rule: { condition: { type: 'ONE_OF_LIST', values: ourCats.slice(0, 500).map((v) => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } },
        ] } });
      }
    } catch (e) { console.warn(`[경고] 경쟁상품 카테고리 드롭다운 실패: ${e.message}`); }
    const values = [COMPARE_HEADER];
    let g = 0;
    for (const [code, c] of competitors) {
      g++;
      if (values.length > 1) values.push(COMPARE_HEADER.map(() => ''));
      const cats = c.compareCats || [];
      const byCat = cats.length ? ourCodes.filter((x) => { const l = catLabel(x); return cats.some((k) => k === l || l.endsWith(`> ${k}`)); }) : [];
      const words = c.compareWords || [];
      const textOf = (x) => { const d = detailOf(x)?.detail || {}, k = d.category || {}; return [itemOf.get(x)?.name, d.goodsNm, catLabel(x), k.d3Name].filter(Boolean).join(' '); };
      const byWord = words.length ? ourCodes.filter((x) => { const t = textOf(x); return words.some((w) => t.includes(w)); }) : [];
      const oursList = [...new Set([...(c.compare || []), ...byCat, ...byWord])];
      groups.set(code, { ours: oursList, why: [(c.compare || []).length ? '상품코드' : '', ...cats, ...words].filter(Boolean).join(', ') });
      for (const ours of oursList) {
        const why = (c.compare || []).includes(ours) ? '' : byCat.includes(ours) ? `카테고리: ${catLabel(ours)}` : `키워드: ${words.filter((w) => textOf(ours).includes(w)).join(', ')}`;
        values.push(rowFor(g, ours, KIND_OURS, why));
      }
      const r = rowFor(g, code, KIND_COMP, c.reason || '');
      if (!r[2]) r[2] = c.brand || '';
      if (!r[4]) r[4] = c.name || '';
      values.push(r);
    }
    await ensureSheets(sheets, [COMPARE_SHEET]);
    await safeOverwrite(sheets, COMPARE_SHEET, colLetter(COMPARE_HEADER.length), values);
    console.log(`   -> '${COMPARE_SHEET}' 탭: 타사 ${competitors.size}개 묶음 갱신`);
  } catch (e) {
    console.warn(`[경고] '${COMPARE_SHEET}' 쓰기 실패: ${e.message}`);
  }
  return groups;
}

// [수정61] 경쟁 상품 슬랙 (사용자 결정 '둘 다'): ① 바뀔 때 바로 알림 ② 매일 오전 9시 하루 요약.
//   env COMPETITOR_SLACK=on 인 브랜드만 (키뮤어). 상태는 숨김 탭 '경쟁_알림상태' A1에 JSON으로.
//   첫 실행은 기준만 저장(알림 없음). 이번 회차에 크롬 데이터가 없는 상품은 비교 안 함(직전 값 유지).
const COMPETITOR_SLACK = (process.env.COMPETITOR_SLACK || 'off').trim().toLowerCase() === 'on';
const COMP_STATE_SHEET = '경쟁_알림상태';
const COMP_SALES_SPIKE = Number(process.env.COMP_SALES_SPIKE || SALES_SPIKE_THRESHOLD);
const COMP_SUMMARY_MIN = 9 * 60; // 오전 9시 이후 첫 회차에 하루 한 번
async function competitorSlack(sheets, competitors, groups, items, info, detailOf, stamp) {
  if (!COMPETITOR_SLACK || !competitors.size) return;
  try {
    await ensureSheets(sheets, [COMP_STATE_SHEET]);
    const cell = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_STATE_SHEET}'!A1` })).data.values?.[0]?.[0];
    let state = null;
    try { state = cell ? JSON.parse(cell) : null; } catch { state = null; }
    const first = !state;
    state = state || { summaryDate: '', items: {} };
    const itemOf = new Map(items.map((p) => [String(p.code), p]));
    const nameOf = (code) => { const c = competitors.get(code) || {}, d = detailOf(code)?.detail || {}; return itemOf.get(code)?.name || d.goodsNm || c.name || code; };
    const brandOf = (code) => { const c = competitors.get(code) || {}, d = detailOf(code)?.detail || {}; return d.brand?.name || c.brand || ''; };
    const won = (n) => `${Number(n).toLocaleString('ko-KR')}원`;
    const evList = (t) => String(t || '').split(/\s*[,\/·]\s*/).map((x) => x.trim()).filter(Boolean);
    const head = (code) => `${brandOf(code) ? `${brandOf(code)} · ` : ''}*<${productUrl(code)}|${nameOf(code)}>*`;

    // ① 변화 알림
    const changes = [];
    for (const code of competitors.keys()) {
      const st = detailOf(code);
      if (!st) continue;
      const d = st.detail, x = info.get(code) || {};
      const cur = { final: x.final ?? null, rate: x.rate ?? null, events: evList(x.events), soldOut: d.goodsSaleType !== 'SALE' || !!d.isOutOfStock };
      const old = state.items[code];
      state.items[code] = cur;
      if (first || !old) continue;
      const parts = [];
      if (cur.final !== null && old.final !== null && cur.final !== old.final) {
        const rateTxt = (cur.rate ?? 0) !== (old.rate ?? 0) ? ` (할인 ${old.rate ?? 0}% → ${cur.rate ?? 0}%)` : '';
        parts.push(`💰 ${won(old.final)} → *${won(cur.final)}*${rateTxt}`);
      }
      const added = cur.events.filter((e) => !(old.events || []).includes(e)), ended = (old.events || []).filter((e) => !cur.events.includes(e));
      if (added.length) parts.push(`🎉 새 행사: ${added.join(', ')}`);
      if (ended.length) parts.push(`행사 끝: ${ended.join(', ')}`);
      if (typeof x.buy30 === 'number' && x.buy30 >= COMP_SALES_SPIKE) parts.push(`🛒 30분 +${x.buy30}개`);
      if (cur.soldOut && !old.soldOut) parts.push('🚨 전체 품절');
      if (!cur.soldOut && old.soldOut) parts.push('✅ 판매 재개');
      if (parts.length) changes.push(`${head(code)}\n      ${parts.join('  ·  ')}`);
    }

    // ② 하루 요약 (오전 9시 이후 첫 회차, 어제 '일별_판매조회' 기준)
    let summary = '';
    const { minutes } = kstClock(currentTime());
    if (!first && minutes >= COMP_SUMMARY_MIN && state.summaryDate !== stamp.date) {
      const y = new Date(`${stamp.date}T00:00:00Z`); y.setUTCDate(y.getUTCDate() - 1);
      const yd = y.toISOString().slice(0, 10);
      const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${SALES_SHEET}'!A2:${SALES_LAST_COL}` })).data.values || [];
      const day = new Map(rows.filter((r) => String(r[0]) === yd).map((r) => [String(r[1]), r]));
      const col = (code, h) => { const r = day.get(code); return r ? (r[SALES_IX[h]] ?? '') : ''; };
      const n = (v) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
      const lines = [];
      let i = 0;
      for (const code of competitors.keys()) {
        i++;
        const sold = col(code, '하루 판매'), view = n(col(code, '보는 사람 최대')), price = n(col(code, '최종가')), rate = n(col(code, '할인율'));
        const ev = col(code, '행사'), rank = col(code, '카테고리 순위'), cat = col(code, '카테고리');
        const bits = [];
        bits.push(n(sold) !== null ? `어제 판매 *${n(sold)}개*` : `어제 판매 ${sold || '-'}`);
        if (view !== null) bits.push(`보는 사람 최대 ${view}명`);
        if (price !== null) bits.push(`${won(price)}${rate ? `(${rate}%)` : ''}`);
        if (ev) bits.push(`🏷 ${ev}`);
        if (rank !== '') bits.push(`${cat || '카테고리'} ${rank}위`);
        let line = `${i}. ${head(code)}\n      ${bits.join('  ·  ')}`;
        const g = groups.get(code);
        if (g && g.ours.length) {
          const ours = g.ours.map((c) => ({ c, v: n(col(c, '하루 판매')) }));
          const sum = ours.reduce((a, o) => a + (o.v || 0), 0);
          const top = ours.filter((o) => o.v).sort((a, b) => b.v - a.v).slice(0, 2).map((o) => `<${productUrl(o.c)}|${(itemOf.get(o.c)?.name || o.c).slice(0, 25)}> ${o.v}개`);
          line += `\n      ↳ 우리 ${g.why ? `(${g.why}) ` : ''}${ours.length}개 어제 판매 합 ${sum}개${top.length ? ` · 많이 팔린 것: ${top.join(', ')}` : ''}`;
        } else line += '\n      ↳ 묶인 우리 상품 없음 (경쟁상품 탭 E·K열)';
        lines.push(line);
      }
      summary = `📊 ${BRAND_LABEL} 경쟁 상품 하루 요약 (${shortDate(yd)} 기준)\n\n${lines.join('\n')}\n_판매 숨김: 무신사가 누적 판매가 적으면 숫자를 0으로 숨겨서 셀 수 없어요._`;
    }

    const blocks = [];
    if (changes.length) blocks.push(`⚔️ ${BRAND_LABEL} 경쟁 상품 변화 (${shortDate(stamp.date)} ${stamp.time})\n\n${changes.map((l, k) => `${k + 1}. ${l}`).join('\n')}`);
    if (summary) blocks.push(summary);
    let sent = true;
    const webhookUrl = process.env.SLACK_WEBHOOK_URL;
    if (blocks.length) {
      const text = blocks.join('\n\n───────────────\n\n') + '\n\n' + runFooter();
      if (DRY_RUN || !webhookUrl) console.log(`[경쟁 슬랙${DRY_RUN ? ' DRY-RUN' : ' · 웹훅 없음'}]\n${text}`);
      else {
        const res = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
        sent = res.ok;
        console.log(sent ? `   -> 경쟁 상품 슬랙 발송 (변화 ${changes.length}건${summary ? ' + 하루 요약' : ''})` : `   [경고] 경쟁 상품 슬랙 실패 (status: ${res.status})`);
      }
    }
    if (summary && sent) state.summaryDate = stamp.date;
    if (first) { state.summaryDate = minutes >= COMP_SUMMARY_MIN ? stamp.date : ''; console.log('   -> 경쟁 상품 알림 기준 저장 (첫 실행이라 알림 없음)'); }
    if (sent || first) await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${COMP_STATE_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values: [[JSON.stringify(state)]] } });
  } catch (e) {
    console.warn(`[경고] 경쟁 상품 슬랙 실패: ${e.message}`);
  }
}

// [수정63] 판매 흐름 알림 (2026-12-15 민혁님 요청, env SALES_FLOW_ALERT=on 브랜드만 = 키뮤어)
//   「실시간 시청자 50명 이상」 대신 평일 SALES_FLOW_HOURS(기본 10·13·16·18시) 회차에
//   「우리 주요 상품 오늘 vs 어제 같은 시각까지 판매」 + 경쟁_비교 묶음별 비교를 보냄.
//   판매 = 그 시각까지 마지막 누적 구매수 − 전날 마지막 기록 누적 구매수 (어제도 그제 마지막 기록부터).
//   누적 0 = 판매 숨김, 기준 0 → N = 집계 불가, 기록 없음 = 어제 기록 없음. D열 알림 OFF 상품도 포함.
//   데이터는 본 시트 XXFW_30분기록 (이번 회차 줄까지 쓴 뒤 읽음).
const SALES_FLOW = (process.env.SALES_FLOW_ALERT || 'off').trim().toLowerCase() === 'on';
const SALES_FLOW_HOURS = (process.env.SALES_FLOW_HOURS || '10,13,16,18').split(',').map(Number);
const SALES_FLOW_TOP = 10;
const SALES_FLOW_LATE_BASE = 23 * 60; // 전날 마지막 기록이 23:00 전이면 「기준 기록」 표시
// 30분기록 칸 번호 (LIKE_LOG_HEADER 기준)
const LOG_IX = Object.fromEntries(LIKE_LOG_HEADER.map((h, i) => [h, i]));

function salesFlowDue(date = currentTime()) {
  const { weekday, minutes } = kstClock(date);
  if (['Sat', 'Sun'].includes(weekday)) return false;
  // shortcut: 그 시각 0~29분 회차면 보냄 → 그 사이 수동 실행이 있으면 한 번 더 감, 잦으면 보낸 회차 기록 추가
  return SALES_FLOW_HOURS.some((h) => minutes >= h * 60 && minutes < h * 60 + 30);
}

// 시트 날짜·시간 (숫자 일련값 또는 글자) → 'YYYY-MM-DD' / 분
function sheetDate(v) {
  if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10);
  const m = String(v ?? '').trim().match(/^(\d{4})[-.\/]\s*(\d{1,2})[-.\/]\s*(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}
function sheetMinutes(v) {
  if (typeof v === 'number') return Math.round((v - Math.floor(v)) * 1440);
  const m = String(v ?? '').trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function addDays(date, n) { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// rows: 30분기록 A~ 줄 (제목 제외, UNFORMATTED). groups: writeCompareTab 결과. 반환: 슬랙 글.
function buildSalesFlow(rows, groups, stamp) {
  const nowMin = sheetMinutes(stamp.time), today = stamp.date, yday = addDays(today, -1);
  const num = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  const recs = new Map(); // 상품번호 → [{date, min, buy, row}] (누적 구매수 있는 줄만, 시간 순)
  const lastBefore = new Map(); // 날짜 → 그 날짜 전 마지막 기록 {date, min} (시트 전체)
  for (const r of rows) {
    const code = String(r[LOG_IX['상품번호']] ?? '').trim(), buy = num(r[LOG_IX['누적 구매수']]);
    const date = sheetDate(r[LOG_IX['날짜']]), min = sheetMinutes(r[LOG_IX['시간']]);
    if (!code || buy === null || !date || min === null) continue;
    if (!recs.has(code)) recs.set(code, []);
    recs.get(code).push({ date, min, buy, row: r });
  }
  for (const list of recs.values()) list.sort((a, b) => (a.date === b.date ? a.min - b.min : a.date < b.date ? -1 : 1));
  const key = (x) => `${x.date} ${hhmm(x.min)}`;
  // 그 날 cutoff분까지 마지막 기록 / 그 날 전 마지막 기록
  const endOf = (list, date, cut) => { let e = null; for (const x of list) if (x.date === date && x.min <= cut) e = x; return e; };
  const baseOf = (list, date) => { let b = null; for (const x of list) if (x.date < date) b = x; return b; };
  for (const d of [today, yday]) for (const list of recs.values()) { const b = baseOf(list, d); if (b && (!lastBefore.has(d) || key(b) > key(lastBefore.get(d)))) lastBefore.set(d, b); }
  // 판매 = 숫자 또는 '판매 숨김' / '집계 불가' / '기록 없음'
  const sold = (list, date, cut) => {
    const e = list && endOf(list, date, cut), b = list && baseOf(list, date);
    if (!e || !b) return { v: '기록 없음', e };
    if (b.date < addDays(date, -1)) return { v: '집계 불가', e }; // 기준이 전날보다 오래됨 = 그 사이 수집 끊김, 며칠치가 섞임
    if (e.buy === 0) return { v: '판매 숨김', e };
    if (b.buy === 0 || e.buy < b.buy) return { v: '집계 불가', e };
    return { v: e.buy - b.buy, e };
  };
  const isNum = (v) => typeof v === 'number';
  const pct = (t, y) => {
    if (!isNum(t) || !isNum(y)) return '';
    if (y === 0) return t > 0 ? '신규' : '';
    const p = Math.round(((t - y) / y) * 100);
    return p > 0 ? `▲${p}%` : p < 0 ? `▼${-p}%` : '±0%';
  };
  const cnt = (v) => (isNum(v) ? `${v.toLocaleString('ko-KR')}장` : v);
  const ydCnt = (v) => (v === '기록 없음' ? '어제 기록 없음' : `어제 ${cnt(v)}`);
  const stat = new Map();
  for (const [code, list] of recs) {
    const t = sold(list, today, nowMin), y = sold(list, yday, nowMin);
    if (!t.e) continue; // 오늘 기록 없는 상품(수집 중지 등)은 뺌
    const r = t.e.row;
    stat.set(code, { code, t: t.v, y: y.v, row: r, yrow: y.e?.row, kind: String(r[LOG_IX['구분']] ?? '').trim(), name: String(r[LOG_IX['상품명']] ?? '').trim() || code });
  }
  const ours = [...stat.values()].filter((s) => s.kind !== KIND_COMP);
  const top = (f) => ours.filter((s) => isNum(s[f])).sort((a, b) => b[f] - a[f]).slice(0, SALES_FLOW_TOP).filter((s) => s[f] > 0);
  const pick = [...new Set([...top('t'), ...top('y')])].sort((a, b) => (isNum(b.t) ? b.t : -1) - (isNum(a.t) ? a.t : -1));
  const sum = (list, f) => (list.some((s) => isNum(s[f])) ? list.reduce((a, s) => a + (isNum(s[f]) ? s[f] : 0), 0) : (list.length ? '집계 불가' : 0));
  const skipped = ours.filter((s) => !isNum(s.t)).length;

  const price = (r) => { const f = num(r[LOG_IX['최종가']]), rate = num(r[LOG_IX['할인율']]); return f === null ? '' : `${f.toLocaleString('ko-KR')}원${rate ? `(${rate}%)` : ''}`; };
  const rank = (s) => {
    const t = num(s.row[LOG_IX['카테고리 순위']]); if (t === null) return ''; // 순위 없으면 칸 생략
    const y = s.yrow ? num(s.yrow[LOG_IX['카테고리 순위']]) : null;
    const ch = y === null ? '' : y > t ? `(▲${y - t})` : y < t ? `(▼${t - y})` : '(-)';
    return `${String(s.row[LOG_IX['카테고리']] ?? '').trim() || '카테고리'} ${t}위${ch}`;
  };
  const viewers = (s) => {
    const t = num(s.row[LOG_IX['보는 사람 수']]); if (t === null) return '';
    const y = s.yrow ? num(s.yrow[LOG_IX['보는 사람 수']]) : null;
    return `👀 지금 ${t}명 (어제 같은 시각 ${y === null ? '기록 없음' : `${y}명`})`;
  };
  const vs = (t, y) => { const p = pct(t, y); return `오늘 ${cnt(t)} (${ydCnt(y)}${p ? ` · ${p}` : ''})`; };
  const link = (s) => `*<${productUrl(s.code)}|${s.name}>*`;

  const head = [];
  head.push(`📊 ${BRAND_LABEL} 판매 흐름 (${shortDate(today)} ${stamp.time} · 어제 ${stamp.time}까지와 비교)`);
  const tp = pct(sum(ours, 't'), sum(ours, 'y'));
  head.push(`우리 상품 전체: 오늘 ${cnt(sum(ours, 't'))} (어제 같은 시각 ${cnt(sum(ours, 'y'))}${tp ? ` · ${tp}` : ''})${skipped ? ` _숨김·집계 불가 ${skipped}개 제외_` : ''}`);
  // 전날 마지막 기록이 자정보다 한참 이르면 그 사이 판매가 넘어옴 → 기준 기록 표시
  for (const [d, label] of [[today, '오늘'], [yday, '어제']]) {
    const b = lastBefore.get(d);
    if (!b) continue;
    if (b.date < addDays(d, -1)) head.push(`⚠️ ${label} 판매 집계 불가: 기준 기록 ${shortDate(b.date)} ${hhmm(b.min)} 뒤로 수집이 끊겨 며칠치가 섞임`);
    else if (b.min < SALES_FLOW_LATE_BASE) head.push(`⚠️ ${label} 기준 기록 ${hhmm(b.min)} (전날 그 뒤 판매가 ${label}에 포함)`);
  }

  const lines = pick.map((s, i) => {
    const sub = [viewers(s), price(s.row) && `최종가 ${price(s.row)}`, rank(s)].filter(Boolean).join(' · ');
    return `${i + 1}. ${link(s)} — ${vs(s.t, s.y)}${sub ? `\n      ${sub}` : ''}`;
  });
  const blocks = [`${head.join('\n')}\n\n${lines.length ? lines.join('\n') : '오늘·어제 판매가 잡힌 우리 상품이 없어요.'}`];

  // 🆚 경쟁: 같은 묶음 이유(예: 코트)·같은 우리 상품끼리 한 묶음
  const comp = new Map();
  for (const [code, g] of groups || []) {
    const k = `${g.why}|${[...g.ours].sort().join(',')}`;
    if (!comp.has(k)) comp.set(k, { why: g.why, ours: g.ours, comps: [] });
    comp.get(k).comps.push(code);
  }
  if (comp.size) {
    const out = ['🆚 경쟁 (경쟁_비교 탭 묶음별)'];
    for (const g of comp.values()) {
      const our = g.ours.map((c) => stat.get(String(c))).filter(Boolean);
      out.push(`*${g.why || '묶음'}* — 우리 묶음 합 오늘 ${cnt(sum(our, 't'))} (어제 ${cnt(sum(our, 'y'))})`);
      for (const c of g.comps) {
        const s = stat.get(String(c));
        if (!s) { out.push(`- ${c} 오늘 기록 없음`); continue; }
        out.push(`- ${link(s)} ${vs(s.t, s.y)}${[price(s.row), rank(s)].filter(Boolean).map((x) => ` · ${x}`).join('')}`);
      }
    }
    blocks.push(out.join('\n'));
  }
  return blocks.join('\n\n───────────────\n\n');
}

async function salesFlowSlack(sheets, groups, stamp) {
  if (!SALES_FLOW) return;
  const preview = process.env.SALES_FLOW_PREVIEW === '1';
  if (!preview && !salesFlowDue()) return;
  try {
    const rows = [];
    for (const { season } of VIEWER_SEASONS) {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${seasonLogSheet(season)}'!A2:${LIKE_LOG_LAST_COL}`, valueRenderOption: 'UNFORMATTED_VALUE' });
      rows.push(...(r.data.values || []));
    }
    const text = buildSalesFlow(rows, groups, stamp) + '\n\n' + runFooter();
    const webhookUrl = process.env.SLACK_WEBHOOK_URL;
    if (DRY_RUN || preview || !webhookUrl) { console.log(`[판매 흐름 슬랙 ${preview ? '미리보기' : DRY_RUN ? 'DRY-RUN' : '웹훅 없음'}]\n${text}`); return; }
    const res = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    console.log(res.ok ? '   -> 판매 흐름 슬랙 발송' : `   [경고] 판매 흐름 슬랙 실패 (status: ${res.status})`);
  } catch (e) {
    console.warn(`[경고] 판매 흐름 알림 실패: ${e.message}`);
  }
}

async function writeSalesDaily(sheets, products, cache, stamp, promoOf = () => '', kindOf = () => KIND_OURS, firstToday = new Map()) {
  const fresh = [];
  // [수정22] 보는 사람 목록(products)에 없는 상품(알림 OFF·품절 감시만 하는 상품 등)도
  //   크롬 수집 값이 있으면 모두 기록. 이름은 products → 상세 이름 순.
  const nameOf = new Map(products.map((p) => [p.code, p.name]));
  const prodOf = new Map(products.map((p) => [p.code, p])); // [수정39] 보는 사람·좋아요
  for (const code of new Set([...products.map((p) => p.code), ...cache.keys()])) {
    const p = { code, name: nameOf.get(code) || '' };
    const c = cache.get(code);
    const st = c && isFresh(c) && c.stock && typeof c.stock === 'object' ? c.stock : null;
    if (!st) continue;
    const s = st.stat || {};
    const d = st.detail || {};
    const buy = numOrNull(s.purchaseTotal);
    const view = numOrNull(s.pageViewTotal);
    if (buy === null && view === null && !d.price) continue;
    const pr = prodOf.get(code) || {};
    const viewers = numOrNull(pr.viewers ?? c.viewers);
    const like = numOrNull(pr.like);
    const soldOut = !!(d.goodsSaleType && d.goodsSaleType !== 'SALE' && d.goodsSaleType !== 'STAND_BY_SALE') ||
      (d.goodsSaleType === 'SALE' && !!d.isOutOfStock);
    fresh.push({ code: p.code, name: p.name || d.goodsNm || '', buy, view, d, viewers, like, soldOut, t: String(c.t || '') });
  }
  if (!fresh.length) {
    console.log(`   -> '${SALES_SHEET}': 크롬 수집에 누적 구매·조회 값이 없어 건너뜀 (수집기 v1.1.0 설치 전이면 정상)`);
    return new Map();
  }

  // 카테고리 순위
  const catCodes = [...new Set(fresh.map((f) => f.d.category?.code).filter(Boolean))];
  const catRanks = catCodes.length ? await fetchCategoryRanks(catCodes) : new Map();
  const rankOf = (f) => {
    const code = f.d.category?.code;
    if (!code || !catRanks.has(code)) return '';
    return catRanks.get(code).get(String(f.code)) ?? '';
  };

  await ensureSheets(sheets, [SALES_SHEET]);
  await ensureColumns(sheets, SALES_SHEET, SALES_HEADER.length); // [수정26] 26칸 넘어가므로 칸부터 늘림
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `'${SALES_SHEET}'!A1:${SALES_LAST_COL}`, valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const rows = res.data.values || [];
  const head = rows[0] || [];
  if (!rows.length || SALES_HEADER.some((h, i) => head[i] !== h)) {
    // 비어 있거나 v1.1.0 때 만든 8칸 제목줄이면 새 제목줄로 바꿈 (앞 8칸 순서는 같음)
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID, range: `'${SALES_SHEET}'!A1`,
      valueInputOption: 'RAW', requestBody: { values: [SALES_HEADER] },
    });
    if (!rows.length) rows.push(SALES_HEADER); else rows[0] = SALES_HEADER;
  }

  // 오늘 줄 위치 / 상품별 직전 기록일 값
  const todayRow = new Map();
  const todayData = new Map(); // [수정39]
  const prev = new Map();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const date = String(r[0] || '').trim();
    const code = String(r[1] || '').trim();
    if (!date || !code) continue;
    if (date === stamp.date) { todayRow.set(code, i + 1); todayData.set(code, r); continue; }
    if (date > stamp.date) continue;
    const old = prev.get(code);
    if (!old || date >= old.date) prev.set(code, { date, buy: numOrNull(r[3]), view: numOrNull(r[4]) });
  }

  const v = (x) => (x === null || x === undefined ? '' : x);
  const updates = [];
  const appends = [];
  const daySales = new Map(); // [수정41]
  daySales.rows = []; // [수정44] 수집원본에 같이 쓸 오늘 줄
  for (const f of fresh) {
    const pv = prev.get(f.code);
    const d = f.d;
    const row = [
      stamp.date, f.code, f.name, v(f.buy), v(f.view),
      pv ? dailyDiff(f.buy, pv.buy, true) : (firstToday.has(f.code) ? dailyDiff(f.buy, firstToday.get(f.code), true) : ''), // [수정47] 어제 줄 없으면 오늘 첫 기록 기준
      pv ? dailyDiff(f.view, pv.view, false) : '',
      `${stamp.date} ${stamp.time}`,
      v(d.price?.normal), v(d.price?.sale), v(d.price?.discountRate), v(d.price?.final),
      (d.labels || []).join('·'),
      v(d.review?.count), v(d.review?.score),
      v(d.delivery?.type), v(d.delivery?.release), v(d.delivery?.arrival),
      d.soonOutOfStock === undefined ? '' : (d.soonOutOfStock ? 'Y' : ''),
      v(d.category?.name), rankOf(f),
      v(d.category?.code), withMusinsaEvents(promoOf(f.code), d), // [수정24] + [수정28]
      kindOf(f.code), // [수정25]
      ...catBrandCols(d), // [수정26]
      ...dailyAgg(todayData.get(f.code), f), // [수정39]
    ];
    daySales.set(String(f.code), row[5]);
    daySales.rows.push(row);
    const at = todayRow.get(f.code);
    if (at) updates.push({ range: `'${SALES_SHEET}'!A${at}:${SALES_LAST_COL}${at}`, values: [row] });
    else appends.push(row);
  }
  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data: updates },
    });
  }
  if (appends.length) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID, range: `'${SALES_SHEET}'!A:${SALES_LAST_COL}`,
      valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: appends },
    });
  }
  const ranked = fresh.filter((f) => rankOf(f) !== '').length;
  console.log(`   -> '${SALES_SHEET}' 탭: 오늘 줄 갱신 ${updates.length}개 · 새 줄 ${appends.length}개 · 카테고리 순위 ${ranked}개 (카테고리 ${catCodes.length}곳)`);
  return daySales; // [수정41] 알림에 '오늘 판매' 표시용
}

// 실행 진입점은 파일 맨 아래의 통합 실행 관리자가 담당합니다.


// =============== 신규: 무신사 품절 모니터링 ===============
const runStockMonitor = (function () {
'use strict';
// Independent stock monitor. Uses the SAME spreadsheet as collect_viewers.js.
const {google} = require('googleapis');
const ID = process.env.VIEWER_SPREADSHEET_ID;
const API = 'https://goods-detail.musinsa.com/api2/goods/';
const HEAD = {'Accept':'application/json','Referer':'https://www.musinsa.com/','User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'};
// 품절 설정은 이 파일에서만 관리 (GitHub에서 변경)
const STOCK_CONFIG = Object.freeze({
  // 한국시간 기준: 평일 09:00~12:00 / 13:30~18:00만 Slack 알림
  notifyStart: 9, notifyEnd: 18, lunchStart: 12, lunchEndHour: 13, lunchEndMinute: 30,
  urgentHour: 15, urgentWindowMinutes: 60,
  stockIntervalMinutes: 30,
  // 반복 알림은 15시 긴급 점검으로 대체 (일반 상태변동 알림은 계속 사용)
  remindHours: 0,
  sizeRemind: true, restockAlert: true,
  // 첫 조회 시 품절 상태는 상태 저장만 하고, 다음 실행부터 변동 감지
});
const NAMES = {legacyProducts:'품절_상품목록',legacySettings:'품절_설정',log:'품절_알림기록',state:'품절_상태저장',seasons:'시즌설정',owners:'담당자 관리',registry:'상품등록',pending:'품절_대기알림',history:'통합이력'};
const REG_HEADER=['시즌','상품번호','상품명','감시 ON/OFF','URL'];
// [수정51] 옛 품절 상품목록에서 상품등록으로 가져오기 (코드그라피 전용). 다른 브랜드는 STOCK_SOURCE_SHEET_ID=none
const SOURCE_SHEET_ID=(()=>{const v=(process.env.STOCK_SOURCE_SHEET_ID??'1TJJhGn4IQzA0uYnoeHJhJdlJGrjn6T2uxJZrtUbotgo').trim();return /^(none|off|)$/i.test(v)?'':v;})();
const SOURCE_GID=1547145187;
const IMPORT_SEASON='26FW';
const SEASON_HEADER=['시즌','감시 ON/OFF','설명'];
const OWNER_HEADER=['담당자명','Slack 멤버 ID','사용 여부'];
const SEASON_RE=/^\d{2}(SS|FW)$/;
const BASE_SEASON_HEADER=['상품번호','상품명','감시 여부','판매 상태','품절 옵션','판매중 옵션','문제 발생 시각','마지막 알림','마지막 확인','현재 좋아요','직전 좋아요','좋아요 증감','오늘 좋아요 증가','최근 보는 사람 수','좋아요 마지막 확인 시각'];
const SEASON_LOG_HEADER=['시각','종류','상품번호','상품명','내용','상품 URL'];
const OPTION_START=6; // [수정58] 상품등록 G열부터 실제 옵션명 헤더를 동적으로 추가 (E열 URL, F열 재고 적음 알림 체크)
// [수정58] F열에 체크한 상품만, 감시 사이즈의 남은 수량이 LOW_STOCK개 이하(1개 이상)로 처음 떨어질 때 품절과 같은 시간대에 알림 (예약발송 상품은 체크 안 하면 됨)
const LOW_STOCK=Number(process.env.LOW_STOCK_THRESHOLD||5); // [수정62] 재고 몇 개 이하 알림 (env LOW_STOCK_THRESHOLD). 상품등록 F1 제목(LOW_HEADER)은 바꾸지 말 것
const LOW_HEADER='재고 5개 이하 알림';
const LOW_COL=5;
// [수정55] 옵션 칸 방식. full(기본·코드그라피) = 옵션 이름 그대로 한 칸씩.
//   size(키뮤어) = 한 상품에 색이 여러 개라 "블랙 / M", "카멜_L"처럼 옵션이 많아서 사이즈만 칸으로 씀 (M 칸 체크 = 모든 색의 M 감시)
const OPTION_COLUMN_MODE=(process.env.OPTION_COLUMN_MODE||'full').trim().toLowerCase();
const colKey=(opt)=>{if(OPTION_COLUMN_MODE!=='size')return String(opt);let t=String(opt).split('/').pop().trim();if(t.includes('_'))t=t.split('_').pop().trim();return t||String(opt);};
const STATE_HEADER=['상품번호','이전 상태 JSON','옵션 캐시 JSON','업데이트 시각'];
const LOG_HEADER=['시각','종류','상품명','내용','URL'];
const TZ='Asia/Seoul';
const fmt=d=>new Intl.DateTimeFormat('sv-SE',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(d).replace(' ',' ');
const hour=d=>Number(new Intl.DateTimeFormat('en-US',{timeZone:TZ,hour:'numeric',hourCycle:'h23'}).format(d));
const kstParts=d=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(d).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));return {date:`${p.year}-${p.month}-${p.day}`,weekday:p.weekday,hour:Number(p.hour),minute:Number(p.minute)};};
// [수정1] 품절 알림 허용 시간은 파일 맨 위 isStockSlackTime() 하나로 통일 (좋아요 쪽과 같은 규칙)
//   ※ 위 STOCK_CONFIG의 notifyStart 등 숫자는 이제 참고용입니다. 시간 변경은 맨 위 STOCK_SLACK_HOURS에서!
const alertAllowed=(d)=>isStockSlackTime(d);
const inHours=(h,a,b)=>a===b?false:(a<b?h>=a&&h<b:h>=a||h<b);
const truth=v=>/^(예|y|yes|o|true|on|1)$/i.test(String(v||'').trim());
const split=v=>String(v||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
const watched=(w,k)=>{const tokens=[k.toLowerCase().trim(),...k.toLowerCase().split('/').map(s=>s.trim())];return !tokens.some(t=>w.skip.includes(t))&&(!w.only.length||tokens.some(t=>w.only.includes(t)));};
const url=g=>`https://www.musinsa.com/products/${g}`;
const esc=s=>String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\|/g,'¦');
const ko={SALE:'판매중',SOLDOUT:'전체 품절',STOP_SALE:'판매 중지',GONE:'상품 삭제됨',STAND_BY_SALE:'판매 대기'};
const safeJSON=(v,def=null)=>{try{return JSON.parse(v);}catch{return def;}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function request(endpoint,body){for(let attempt=0;attempt<3;attempt++){try{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),15000);let res;try{res=await fetch(endpoint,{method:body?'POST':'GET',headers:{...HEAD,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:controller.signal});}finally{clearTimeout(timer);}if(res.status===404)return {gone:true};if([429,500,502,503,504].includes(res.status)&&attempt<2){await sleep(700*(attempt+1));continue;}if(!res.ok)return {error:`HTTP ${res.status}`};const json=await res.json();return {data:json.data};}catch(e){if(attempt===2)return {error:e.message};await sleep(700*(attempt+1));}}}
// [수정16-브라우저수집] 품절 판정에 쓰는 상품 정보도 무신사에 직접 묻지 않고(403 차단)
//   크롬이 적어 둔 '브라우저_수집' 탭의 데이터로 만듭니다.
//   판정 규칙(판매 상태, 옵션별 재고 → 사이즈 품절)은 예전 코드와 똑같습니다.
//   예전 직접 호출 코드(request)는 참고용으로만 남겨 두고 더 이상 쓰지 않습니다.
async function getProduct(g){
  const cache=browserCachePromise?await browserCachePromise:new Map();
  const c=cache.get(g);
  if(!c)return {error:'크롬 수집 데이터 없음'};
  if(!isFresh(c))return {error:`크롬 수집 데이터가 오래됨 (${c.t||'시각 없음'})`};
  const s=c.stock;
  if(!s)return {error:'크롬 수집에 품절 데이터 없음'};
  if(s.error)return {error:`크롬 수집 실패: ${s.error}`};
  if(s.gone)return {name:g,status:'GONE',sizes:{},cache:null}; // 상품 페이지 404 = 삭제됨
  if(!s.detail)return {error:'크롬 수집 형식이 다름 (detail 없음 — 다른 수집 스크립트 의심)'}; // [수정27] 삭제로 오판 금지
  const d=s.detail;
  let status=d.goodsSaleType||'UNKNOWN';
  if(status==='SALE'&&d.isOutOfStock)status='SOLDOUT';                  // 판매중인데 전체 재고 없음 = 전체 품절
  const options=(s.options||[]).filter(x=>!x.isDeleted).map(x=>({        // 옵션 이름 만들기 (예: "블랙 / L")
    no:x.no,
    label:(x.optionValues||[]).map(v=>v.name).join(' / ')||x.managedCode||String(x.no),
    active:x.activated!==false,
  }));
  const sizes={},remain={};
  if(options.length){
    // 재고: productVariantId(=옵션 번호)별로 outOfStock이 false면 "재고 있음"
    const stock=new Map((s.inventory||[]).map(x=>[String(x.productVariantId),x.outOfStock===false]));
    for(const o of options)sizes[o.label]=o.active&&stock.get(String(o.no))===true;
    // [수정58] 남은 수량 (수집기 1.3.2+/키뮤어 1.3.3+가 보냄. 없으면 빈 값)
    const qty=new Map((s.inventory||[]).filter(x=>typeof x.remainQuantity==='number').map(x=>[String(x.productVariantId),x.remainQuantity]));
    for(const o of options)if(qty.has(String(o.no)))remain[o.label]=qty.get(String(o.no));
  }
  return {name:d.goodsNm||g,status,sizes,remain,cache:null};
}
function issue(st,w,sizeRemind){if(st.status==='STAND_BY_SALE'||st.status==='UNKNOWN')return null;if(st.status!=='SALE')return '🚫 '+(ko[st.status]||st.status);if(!sizeRemind)return null;const missing=Object.keys(st.sizes||{}).filter(k=>watched(w,k)&&!st.sizes[k]);return missing.length?'❌ '+missing.join(', ')+' 품절':null;}
function diff(old,cur,w,restock){const out=[];if(old.status!==cur.status){if(cur.status==='SALE'){if(restock)out.push('✅ 판매 재개');}else out.push('🚫 '+(ko[cur.status]||cur.status));}if(cur.status==='GONE')return out;for(const [k,v] of Object.entries(cur.sizes||{})){if(!watched(w,k))continue;if(old.sizes?.[k]===true&&!v)out.push(`❌ ${k} 품절`);else if(old.sizes?.[k]===false&&v&&restock)out.push(`✅ ${k} 재입고`);}for(const [k,v] of Object.entries(old.sizes||{})){if(!(k in cur.sizes)&&v&&old.status!=='GONE'&&watched(w,k))out.push(`❌ ${k} 옵션 삭제`);}return out;}
async function main(){if(!ID||!process.env.GOOGLE_SERVICE_ACCOUNT_JSON)throw Error('GOOGLE_SERVICE_ACCOUNT_JSON / VIEWER_SPREADSHEET_ID 필수');const credentials=JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);const auth=new google.auth.GoogleAuth({credentials,scopes:['https://www.googleapis.com/auth/spreadsheets']});const sheets=google.sheets({version:'v4',auth});const meta=await sheets.spreadsheets.get({spreadsheetId:ID});const byName=new Map((meta.data.sheets||[]).map(x=>[x.properties.title,x.properties.sheetId]));const needed=[NAMES.log,NAMES.state,NAMES.seasons,NAMES.registry,NAMES.pending,NAMES.history];const missing=needed.filter(n=>!byName.has(n));if(missing.length){const r=await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:missing.map(title=>({addSheet:{properties:{title}}}))}});for(const s of r.data.replies)byName.set(s.addSheet.properties.title,s.addSheet.properties.sheetId);}
const read=async(range)=>((await sheets.spreadsheets.values.get({spreadsheetId:ID,range})).data.values||[]);
const put=async(range,values)=>sheets.spreadsheets.values.update({spreadsheetId:ID,range,valueInputOption:'RAW',requestBody:{values}});
const ensureHeader=async(name,header)=>{const rows=await read(`'${name}'!A1:${String.fromCharCode(64+header.length)}1`);if(!rows.length||!rows[0].some(x=>String(x).trim()))await put(`'${name}'!A1`,[header]);else if(header.some((h,i)=>rows[0][i]!==h))throw Error(`${name} 헤더가 예상 구조와 다릅니다. 기존 데이터를 보호하기 위해 중단합니다.`);};
// 기존 시트는 절대 삭제/초기화하지 않는다. 기존 이름 탭도 보존한다.
// 기존 상품등록 A:D는 보존하고 E열이 비어 있을 때만 URL 헤더 추가.
const oldRegistryHeader=(await read(`'${NAMES.registry}'!A1:ZZ1`))[0]||[];
if(oldRegistryHeader[4]&&oldRegistryHeader[4]!=='URL')throw Error('상품등록 E열에 기존 옵션이 있어 자동 이전을 중단합니다.');
// 기존 A:D가 정상이고 E1이 비어 있다면 E1만 안전하게 채운다.
// 기존 행과 옵션 데이터는 삭제하거나 덮어쓰지 않는다.
const originalPrefix=REG_HEADER.slice(0,4);
if(oldRegistryHeader.some(x=>String(x||'').trim())){
  if(originalPrefix.some((h,i)=>String(oldRegistryHeader[i]||'').trim()!==h)){
    throw Error(`상품등록 A:D 헤더 불일치. 실제: ${JSON.stringify(oldRegistryHeader.slice(0,5))}`);
  }
  if(!oldRegistryHeader[4])await put(`'${NAMES.registry}'!E1`,[['URL']]);
}
await ensureHeader(NAMES.registry,REG_HEADER);
// [수정58] F열 '재고 5개 이하 알림' 칸이 없으면 F열 자리에 칸을 끼워 넣음 (기존 사이즈 칸과 체크는 오른쪽으로 그대로 밀림)
{const h=((await read(`'${NAMES.registry}'!F1`))[0]||[])[0];
 if(String(h||'').trim()!==LOW_HEADER){
   await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:[{insertDimension:{range:{sheetId:byName.get(NAMES.registry),dimension:'COLUMNS',startIndex:LOW_COL,endIndex:LOW_COL+1},inheritFromBefore:false}}]}});
   await put(`'${NAMES.registry}'!F1`,[[LOW_HEADER]]);
   console.log(`   -> 상품등록 F열에 '${LOW_HEADER}' 칸 추가 (사이즈 칸은 G열부터)`);
 }}
await ensureHeader(NAMES.seasons,SEASON_HEADER);
await ensureHeader(NAMES.pending,['시각','상품번호','메시지']);
// 기존 상품등록 탭을 새 양식으로 덮어쓰지 않는다. 기존 데이터가 있으면 안전하게 중단한다.
const regHeader=(await read(`'${NAMES.registry}'!A1:ZZ1`))[0]||[];
if(REG_HEADER.some((h,i)=>regHeader[i]!==h))throw Error('상품등록 헤더 불일치: 자동 이전하지 않고 중단합니다.');
const seasonRows=await read(`'${NAMES.seasons}'!A2:C`);
const seasonMap=new Map(seasonRows.filter(r=>SEASON_RE.test(String(r[0]||'').trim())).map(r=>[String(r[0]).trim(),truth(r[1])]));
// 상품등록에 등장한 모든 시즌을 자동 발견. 새 시즌은 반드시 OFF로 시작한다.
const registeredSeasonNames=[...new Set((await read(`'${NAMES.registry}'!A2:A`)).map(r=>String(r[0]||'').trim().toUpperCase()).filter(x=>SEASON_RE.test(x)))];
const suggested=registeredSeasonNames;
const newSeasons=suggested.filter(x=>!seasonMap.has(x)).map(x=>[x,'OFF','필요한 시즌만 ON으로 변경']);
if(newSeasons.length){await put(`'${NAMES.seasons}'!A${seasonRows.length+2}`,newSeasons);for(const r of newSeasons)seasonMap.set(r[0],false);}
const ownerRows=[]; // [수정18] '담당자 관리' 탭 사용 중지 (2026-12-08) → 슬랙 @멘션 없음
const memberId=/^[UW][A-Z0-9]{6,}$/;
const activeOwners=ownerRows.filter(r=>r[0]&&!['OFF','FALSE','아니오','0'].includes(String(r[2]||'ON').trim().toUpperCase()));
const ownerMentions=()=>activeOwners.map(r=>memberId.test(String(r[1]||''))?`<@${r[1]}>`:esc(r[0])).join(' ');
const now=currentTime(),stamp=fmt(now),kst=kstParts(now); // [수정1] 테스트 시각(TEST_NOW) 지원
console.log(`[진단] 품절 알림 시간 판정: ${alertAllowed(now)?'보냄 가능':'보내지 않음(대기열 저장)'} (${stamp} ${kst.weekday})`);
const changeOpen=alertAllowed(now);
const remindOpen=false; // 일반 재알림은 비활성화, 15시 긴급 점검만 사용
const remindMs=Infinity;
const urgentOpen=changeOpen&&kst.hour===STOCK_CONFIG.urgentHour&&kst.minute<STOCK_CONFIG.urgentWindowMinutes;
// 원본 문서에서 gid로 정확한 탭을 찾아 읽는다. 원본 문서는 수정하지 않는다.
// 원본 상품번호는 URL / 숫자 / HYPERLINK 문자열 중 어느 형식이어도 숫자만 추출한다.
const parseNo=v=>{const x=String(v??'').trim();const m=x.match(/(?:musinsa\.com\/(?:products|app\/goods)\/|goodsNo[=:]|^)(\d{5,})(?!\d)/i);return m?m[1]:null;};
if(SOURCE_SHEET_ID){ // [수정51]
const sourceMeta=await sheets.spreadsheets.get({spreadsheetId:SOURCE_SHEET_ID,fields:'sheets(properties(sheetId,title))'});
const sourceTab=(sourceMeta.data.sheets||[]).find(x=>x.properties.sheetId===SOURCE_GID)?.properties.title;
if(!sourceTab)throw Error(`원본 상품목록 gid ${SOURCE_GID}를 찾을 수 없습니다.`);
const sourceValues=(await sheets.spreadsheets.values.get({spreadsheetId:SOURCE_SHEET_ID,range:`'${sourceTab.replace(/'/g,"''")}'!A1:Z`,valueRenderOption:'FORMATTED_VALUE'})).data.values||[];
const existingRegistry=await read(`'${NAMES.registry}'!A2:E`);
const seen=new Set(existingRegistry.map(r=>parseNo(r[1])).filter(Boolean));
const incoming=[];
for(const row of sourceValues.slice(1)){
  const goodsNo=parseNo(row[0])||parseNo(row[1]);
  if(!goodsNo||seen.has(goodsNo))continue;
  // 원본: A 상품 URL, F 상품명 (기존 품절_상품목록 구조)
  const name=String(row[5]||'').trim()||String(row[1]||'').trim().replace(/^\d{5,}$/,'');
  incoming.push([IMPORT_SEASON,goodsNo,name,false,`=IF(B${existingRegistry.length+incoming.length+2}=\"\",\"\",\"https://www.musinsa.com/products/\"&B${existingRegistry.length+incoming.length+2})`]);
  seen.add(goodsNo);
}
if(incoming.length){
  await sheets.spreadsheets.values.update({spreadsheetId:ID,range:`'${NAMES.registry}'!A${existingRegistry.length+2}`,valueInputOption:'USER_ENTERED',requestBody:{values:incoming}});
}
console.log(`원본 상품목록 읽기 성공: 신규 ${incoming.length}개 등록 (기본 감시 OFF)`);
} // [수정51]
// 이미 등록된 상품에도 URL 수식을 채우되 기존 사용자 입력은 덮어쓰지 않는다.
const currentRegistry=await read(`'${NAMES.registry}'!A2:E`);
const urlUpdates=[];
for(let i=0;i<currentRegistry.length;i++)if(parseNo(currentRegistry[i][1])&&!currentRegistry[i][4])urlUpdates.push({range:`'${NAMES.registry}'!E${i+2}`,values:[[ `=IF(B${i+2}=\"\",\"\",\"https://www.musinsa.com/products/\"&B${i+2})` ]]});
for(let i=0;i<urlUpdates.length;i+=100)await sheets.spreadsheets.values.batchUpdate({spreadsheetId:ID,requestBody:{valueInputOption:'USER_ENTERED',data:urlUpdates.slice(i,i+100)}});
const rows=await read(`'${NAMES.registry}'!A2:ZZ`);
const stateRows=await read(`'${NAMES.state}'!A2:D`);
const state=new Map(stateRows.filter(r=>r[0]).map(r=>[String(r[0]),{old:safeJSON(r[1]),cache:safeJSON(r[2])}]));
const productRows=rows.map((r,i)=>({index:i,season:String(r[0]||'').trim().toUpperCase(),goodsNo:/^\d{5,}$/.test(String(r[1]||'').trim())?String(r[1]).trim():null,enteredName:String(r[2]||'').trim(),enabled:r[3]===true||truth(r[3]),raw:r}));
// ON 시즌은 대시보드 생성 및 감시, OFF 시즌은 기존 탭과 기록을 그대로 보존.
const allSeasons=[...new Set(productRows.map(r=>r.season).filter(x=>SEASON_RE.test(x)&&seasonMap.get(x)===true))];
const seasonTitles=allSeasons.flatMap(x=>[x,`${x}_30분기록`]); // [수정20]
const toCreate=seasonTitles.filter(x=>!byName.has(x));
if(toCreate.length){const added=await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:toCreate.map(title=>({addSheet:{properties:{title}}}))}});for(const r of added.data.replies)byName.set(r.addSheet.properties.title,r.addSheet.properties.sheetId);}
// 26FW의 기존 O:AZ는 이전 테스트 컬럼. 첫 실행에 별도 탭에 백업하고 O열만 새 용도로 전환.
// P:AZ는 검증 완료 전까지 삭제/초기화하지 않는다. A:N 헤더는 기존 구조와 호환되는지 확인한다.
const columnName = n => {let out='';for(n++;n;n=Math.floor((n-1)/26))out=String.fromCharCode(65+(n-1)%26)+out;return out;};
const normHeader=s=>String(s??'').normalize('NFKC').replace(/[\\s\\u200B-\\u200D\\uFEFF]/g,'').trim();
for(const season of allSeasons){
  const head=(await read(`'${season}'!A1:AZ1`))[0]||[];
  const expected=BASE_SEASON_HEADER.slice(0,14);
  if(!head.some(v=>normHeader(v))){
    await put(`'${season}'!A1`,[BASE_SEASON_HEADER]);
  } else {
    const bad=expected.findIndex((h,i)=>normHeader(head[i])!==normHeader(h));
    if(bad!==-1)throw Error(`${season} ${columnName(bad)}열 제목이 예상과 다릅니다: ${JSON.stringify(head[bad])}. 기존 데이터 보호를 위해 중단`);
    if(normHeader(head[14])!==normHeader(BASE_SEASON_HEADER[14])){
      const backupTitle=`${season}_구열백업`;
      if(!byName.has(backupTitle)){
        const oldRows=await read(`'${season}'!O1:AZ`);
        const created=await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:[{addSheet:{properties:{title:backupTitle}}}]}});
        byName.set(backupTitle,created.data.replies[0].addSheet.properties.sheetId);
        const backupValues=[['원본 O열부터 AZ열까지 (기존 테스트 컬럼 백업)'],...oldRows];
        for(let i=0;i<backupValues.length;i+=300){
          await put(`'${backupTitle}'!A${i+1}`,backupValues.slice(i,i+300));
        }
        const check=await read(`'${backupTitle}'!A1:AL`);
        if(check.length!==backupValues.length)throw Error('구열 백업 검증 실패. O열 변경 중단');
        console.log(`[백업] ${backupTitle} 생성, 기존 O:AZ ${oldRows.length}행 보존`);
      }else{
        const existingBackup=await read(`'${backupTitle}'!A1:A2`);
        if(!existingBackup.length)throw Error('구열백업 탭이 비어 있습니다. O열 변경 중단');
      }
      await put(`'${season}'!O1`,[[BASE_SEASON_HEADER[14]]]);
    }
    console.log(`[진단] ${season} A:O 검증 완료, P:AZ 보존`);
  }
}
await ensureHeader(NAMES.history,['시각','시즌','종류','상품번호','상품명','내용','상품 URL']);
// 상품등록: 옵션은 상품 API가 제공한 실제 옵션명으로만 열을 추가한다.
// 옵션별 체크는 기본 TRUE로 초기화하고, 사용자가 해제하면 이후 자동 실행에서 유지한다.
let optionHeaders=(await read(`'${NAMES.registry}'!G1:ZZ1`))[0]||[]; // [수정58] G열부터
let optionColumn=new Map(optionHeaders.map((v,i)=>[String(v),OPTION_START+i]).filter(x=>x[0]));
// [수정55] size 방식인데 예전 '색+사이즈' 칸이 있으면, 사람이 해제한 칸(FALSE)이 없을 때만 옵션 칸을 비우고 사이즈 칸으로 다시 만듦
if(OPTION_COLUMN_MODE==='size'&&optionHeaders.some(h=>String(h).trim()&&colKey(h)!==String(h))){
  const touched=rows.some(r=>r.slice(OPTION_START).some(v=>v===false||String(v).toUpperCase()==='FALSE'));
  if(touched)console.warn('[경고] 상품등록 옵션 칸에 해제한 체크가 있어 사이즈 칸으로 바꾸지 않았어요. G열부터 옵션 칸을 지우면 다음 회차에 사이즈 칸으로 다시 만들어요.');
  else{
    await sheets.spreadsheets.values.clear({spreadsheetId:ID,range:`'${NAMES.registry}'!G1:ZZ`});
    await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:[{setDataValidation:{range:{sheetId:byName.get(NAMES.registry),startRowIndex:0,startColumnIndex:OPTION_START}}}]}});
    for(const r of rows)r.length=Math.min(r.length,OPTION_START);
    optionHeaders=[];optionColumn=new Map();
    console.log('   -> 상품등록 옵션 칸을 사이즈 칸으로 바꿈 (색+사이즈 칸 정리)');
  }
}
// [수정55] 칸이 모자라면 오른쪽에 칸 추가 (새 시트는 Z열까지라 AA 이후에 쓰면 400 오류)
let regColCount=null;
const ensureRegCols=async(need)=>{if(regColCount===null){const m=await sheets.spreadsheets.get({spreadsheetId:ID,fields:'sheets(properties(sheetId,gridProperties(columnCount)))'});regColCount=(m.data.sheets||[]).find(x=>x.properties.sheetId===byName.get(NAMES.registry))?.properties.gridProperties.columnCount||26;}if(need>regColCount){await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:[{appendDimension:{sheetId:byName.get(NAMES.registry),dimension:'COLUMNS',length:need-regColCount}}]}});regColCount=need;}};
// [수정21] D열(감시 ON/OFF)은 이제 '슬랙 알림 ON/OFF'만 뜻함 (2026-12-09). 시즌 ON 상품은 D열과 상관없이 모두 조회·기록.
const candidate=productRows.filter(r=>r.goodsNo&&seasonMap.get(r.season)===true);
console.log('[진단] 시즌설정 26FW:', JSON.stringify({value:seasonMap.get('26FW'),raw:seasonRows.find(r=>String(r[0]).trim()==='26FW')}));
console.log('[진단] 상품등록:', JSON.stringify({total:productRows.length, validNumbers:productRows.filter(r=>r.goodsNo).length, checked:productRows.filter(r=>r.enabled).length, checked26FW:productRows.filter(r=>r.enabled&&r.season==='26FW').length, candidates:candidate.length}));
console.log('[진단] 6885281:', JSON.stringify(productRows.find(r=>r.goodsNo==='6885281')||{message:'상품등록에서 번호를 찾지 못함'}));
if(!candidate.length) console.warn('[진단] 실제 조회 대상 0개: 시즌 ON, 상품 감시 ON, 시즌 26FW, 상품번호 조건을 확인하세요.');
const fetched=new Map();
await loadBrowserCache(sheets,ID); // [수정16] 크롬 수집 결과를 먼저 읽어 둠 (getProduct가 여기서 꺼내 씀)
for(const g of [...new Set(candidate.map(r=>r.goodsNo))]){
  const cur=await getProduct(g,state.get(g)?.cache);
  fetched.set(g,cur);
  console.log(`[진단] 옵션조회 ${g}: ${JSON.stringify({status:cur.status,error:cur.error||null,optionCount:Object.keys(cur.sizes||{}).length,options:Object.keys(cur.sizes||{}).slice(0,25)})}`);
  if(cur.error){console.warn(`상품 ${g} 조회 실패: ${cur.error}`);continue;}
  for(const opt of [...new Set(Object.keys(cur.sizes||{}).map(colKey))])if(!optionColumn.has(opt)){
    const idx=OPTION_START+optionHeaders.length;
    if(idx>=702)throw Error('상품등록 옵션 컬럼이 ZZ를 초과했습니다.');
    await ensureRegCols(idx+1); // [수정55]
    optionHeaders.push(opt);optionColumn.set(opt,idx);
    const col=(n)=>{let out='';for(n++;n;n=Math.floor((n-1)/26))out=String.fromCharCode(65+(n-1)%26)+out;return out;};
    await put(`'${NAMES.registry}'!${col(idx)}1`,[[opt]]);
  }
}
// 체크박스는 실제 상품 옵션에만 적용. 옵션이 없는 셀에는 체크박스를 넣지 않는다.
// 사용자가 해제한 FALSE 값은 절대로 다시 TRUE로 바꾸지 않는다.
const checkboxRequests=[];
// 상품 감시 ON/OFF (D열) 및 시즌설정 (B열) 체크박스
for(const [sheetName,col,start,end] of [[NAMES.registry,3,1,Math.max(2,rows.length+1)],[NAMES.registry,LOW_COL,1,Math.max(2,rows.length+1)] /* [수정58] */,[NAMES.seasons,1,1,Math.max(2,seasonRows.length+newSeasons.length+1)]]){
  checkboxRequests.push({setDataValidation:{range:{sheetId:byName.get(sheetName),startRowIndex:start,endRowIndex:end,startColumnIndex:col,endColumnIndex:col+1},rule:{condition:{type:'BOOLEAN'},strict:true,showCustomUi:true}}});
}

const optionCellWrites=[];
// [수정57] 상품등록 C열(상품명)이 비어 있으면 크롬 수집의 무신사 상품명으로 채움 (사람이 적은 이름은 그대로)
for(const r of productRows){const cur=fetched.get(r.goodsNo);if(r.goodsNo&&!r.enteredName&&cur&&!cur.error&&cur.name&&cur.name!==r.goodsNo){optionCellWrites.push({range:`'${NAMES.registry}'!C${r.index+2}`,values:[[cur.name]]});r.enteredName=cur.name;}}
for(const r of candidate)if(r.raw[3]===undefined||r.raw[3]==='')optionCellWrites.push({range:`'${NAMES.registry}'!D${r.index+2}`,values:[[false]]});
// 기존 시즌설정에 ON/OFF 텍스트가 있으면 체크박스 표시를 위해 TRUE/FALSE로 변환.
for(let i=0;i<seasonRows.length;i++)if(SEASON_RE.test(String(seasonRows[i][0]||'').trim())){
  const v=seasonRows[i][1];if(v!==true&&v!==false)optionCellWrites.push({range:`'${NAMES.seasons}'!B${i+2}`,values:[[truth(v)]]});
}
for(let i=0;i<newSeasons.length;i++)optionCellWrites.push({range:`'${NAMES.seasons}'!B${seasonRows.length+i+2}`,values:[[false]]});

for(const r of candidate){const cur=fetched.get(r.goodsNo);if(!cur||cur.error||cur.status==='GONE')continue;
  const curCols=new Set(Object.keys(cur.sizes||{}).map(colKey)); // [수정55]
  for(const [opt,idx] of optionColumn){
    if(curCols.has(opt))continue;
    // [수정11] 이 상품에 지금 없는 옵션 칸:
    //   예전에는 칸에 값(체크 해제 FALSE 등)이 있으면 지워버렸습니다.
    //   → 무신사 API가 잠깐 옵션을 빼먹으면 사용자가 해제한 체크가 사라지고,
    //     옵션이 돌아오면 다시 TRUE(체크)로 되살아나는 문제가 있었습니다.
    //   이제는 "빈 칸"일 때만 체크박스 모양을 없애고, 값이 있는 칸은 절대 건드리지 않습니다.
    const cellValue=r.raw[idx];
    if(cellValue===undefined||cellValue==='')checkboxRequests.push({setDataValidation:{range:{sheetId:byName.get(NAMES.registry),startRowIndex:r.index+1,endRowIndex:r.index+2,startColumnIndex:idx,endColumnIndex:idx+1}}});
  }
  for(const opt of curCols){ // [수정55] 칸 하나에 체크박스 하나
    const idx=optionColumn.get(opt);const prev=r.raw[idx];
    const cellRow=r.index+1;
    checkboxRequests.push({setDataValidation:{range:{sheetId:byName.get(NAMES.registry),startRowIndex:cellRow,endRowIndex:cellRow+1,startColumnIndex:idx,endColumnIndex:idx+1},rule:{condition:{type:'BOOLEAN'},strict:true,showCustomUi:true}}});
    if(prev===undefined||prev==='')optionCellWrites.push({range:`'${NAMES.registry}'!${(function(n){let o='';for(n++;n;n=Math.floor((n-1)/26))o=String.fromCharCode(65+(n-1)%26)+o;return o;})(idx)}${r.index+2}`,values:[[true]]});
  }
}
for(let i=0;i<checkboxRequests.length;i+=100)await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:checkboxRequests.slice(i,i+100)}});
for(let i=0;i<optionCellWrites.length;i+=100)await sheets.spreadsheets.values.batchUpdate({spreadsheetId:ID,requestBody:{valueInputOption:'RAW',data:optionCellWrites.slice(i,i+100)}});
// 시즌 OFF 또는 상품 OFF면 감시 중단. 사이즈는 실제 옵션 중 체크된 항목만 감시.
for(const r of productRows){const cur=fetched.get(r.goodsNo);r.w={only:[],skip:[]};if(cur&&!cur.error){for(const opt of Object.keys(cur.sizes||{})){const idx=optionColumn.get(colKey(opt));const v=r.raw[idx];if(v===false||String(v).toUpperCase()==='FALSE')r.w.skip.push(opt.toLowerCase());else r.w.only.push(opt.toLowerCase());}if(Object.keys(cur.sizes||{}).length&&!r.w.only.length)r.w.only=['__NO_OPTIONS_SELECTED__'];}}
// [수정21] grouped = 시즌 ON 상품 전체 (조회·상태저장·기록 대상). alertOn = 그중 D열 ON (슬랙 알림 대상).
const grouped=new Map();for(const r of productRows){if(r.goodsNo&&seasonMap.get(r.season)===true){if(!grouped.has(r.goodsNo))grouped.set(r.goodsNo,[]);grouped.get(r.goodsNo).push(r);}}
const alertOn=new Set([...grouped].filter(([g,group])=>group.some(r=>r.enabled)).map(([g])=>g)); // [수정21]
const alerts=[],lowAlerts=[],lowGoods=[],reminders=[],urgents=[],urgentGoods=[],logs=[],seasonLogs=new Map();
// 대기알림 읽기: t=처음 쌓인 시각, g=상품번호, line=보낼 문장
let pending=(await read(`'${NAMES.pending}'!A2:C`)).filter(r=>r[1]&&r[2]).map(r=>({t:String(r[0]||stamp),g:String(r[1]),line:String(r[2])}));
const nextState=new Map(state);
// ─────────────────────────────────────────────────────────
// [수정5] 감시 OFF(상품등록 D열 해제) 또는 시즌 OFF 상품의 대기알림은 큐에서 뺍니다.
//   grouped = 지금 "감시 ON + 시즌 ON" 인 상품들만 모아 둔 지도입니다.
//   예전에는 이 확인이 없어서, 주말에 쌓인 메시지가 D열을 꺼도 월요일에 발송됐습니다.
//   뺀 메시지는 품절_알림기록에 '대기알림 취소' 로 한 줄 남겨 기록은 보존합니다.
//   (매 실행마다 확인하므로, 토요일에 OFF로 바꾸면 그 즉시 큐에서 사라집니다.)
// ─────────────────────────────────────────────────────────
{
  const keep=[],dropped=[];
  for(const p of pending)(alertOn.has(p.g)?keep:dropped).push(p); // [수정21] 알림 OFF 상품도 큐에서 뺌
  for(const p of dropped)logs.push([stamp,'대기알림 취소(알림 OFF)',p.g,p.line.slice(0,300),url(p.g)]);
  if(dropped.length)console.log(`[대기알림] 감시 OFF/시즌 OFF 상품 ${dropped.length}건을 발송 대기열에서 제외: ${[...new Set(dropped.map(p=>p.g))].join(', ')}`);
  pending=keep;
}
// [수정9] 감시를 끈 상품의 이전 상태에 "멈춘 시각(pausedAt)" 표시만 남깁니다. (삭제하지 않음)
//   나중에 다시 ON 하면, 꺼져 있던 동안의 변화를 한꺼번에 알리지 않고
//   그 시점 상태를 새 기준으로 다시 잡습니다. (미해결 문제는 15시 점검에서 다시 잡힘)
for(const [g,v] of state){
  if(!grouped.has(g)&&v&&v.old&&!v.old.pausedAt)nextState.set(g,{old:{...v.old,pausedAt:now.getTime()},cache:v.cache});
}
for(const [g,group] of grouped){const stored=state.get(g)||{};const cur=fetched.get(g)||await getProduct(g,stored.cache);if(cur.error){console.warn(`상품 ${g} 조회 실패: ${cur.error}`);for(const r of group)r.out=[stored.old?.name||'',`❓ 확인 실패 (${cur.error})`,'','','','',stamp];continue;}
const old=stored.old;
const notify=alertOn.has(g); // [수정21] false면 변동은 기록만 하고 슬랙·대기알림·재알림·15시 점검은 안 함
const resumed=!!old?.pausedAt; // [수정9] OFF였다가 이번에 다시 ON 된 상품인가?
if(resumed){console.log(`[감시 재개] ${g}: 꺼져 있던 동안의 변화는 알리지 않고 지금 상태를 새 기준으로 저장`);logs.push([stamp,'감시 재개(기준 재설정)',old.name||g,'OFF 기간 변화는 알림 생략',url(g)]);}
// 단발성 404는 삭제로 확정하지 않는다. 2회 연속 404일 때만 확정.
if(cur.status==='GONE'&&old?.status!=='GONE'&&(old?.goneCount||0)<1){const pendingOld={...old,goneCount:(old?.goneCount||0)+1};nextState.set(g,{old:pendingOld,cache:stored.cache});for(const r of group)r.out=[old?.name||'','❓ 삭제 여부 재확인 중','','','','',stamp];continue;}
const merged={name:cur.status==='GONE'&&old?old.name:(cur.name||group[0].enteredName||g),status:cur.status,sizes:(cur.status==='GONE'&&old?old.sizes:cur.sizes)||{},issueSince:resumed?null:(old?.issueSince||null),lastAlert:resumed?null:(old?.lastAlert||null),goneCount:cur.status==='GONE'?(old?.goneCount||0)+1:0,lastUrgentDate:old?.lastUrgentDate||null};const watch={only:[],skip:[]}; // All monitored rows contribute; each row retains its own filtering.
const issues=group.map(r=>issue(merged,r.w,STOCK_CONFIG.sizeRemind)).filter(Boolean);const hasIssue=issues.length>0;if(!hasIssue){merged.issueSince=null;merged.lastAlert=null;}else if(!merged.issueSince)merged.issueSince=now.getTime();
const messages=(old&&!resumed)?[...new Set(group.flatMap(r=>diff(old,merged,r.w,STOCK_CONFIG.restockAlert)))]:[];const who=ownerMentions();const line=(message)=>`• <${url(g)}|${esc(merged.name)}> — ${message}${who?' '+who:''}`;
if(messages.length&&!notify){const message=messages.join(' · ');logs.push([stamp,'변동(알림 OFF)',merged.name,message,url(g)]);for(const r of group){if(!seasonLogs.has(r.season))seasonLogs.set(r.season,[]);seasonLogs.get(r.season).push([stamp,'변동(알림 OFF)',g,merged.name,message,url(g),'']);}}
else if(messages.length){const message=messages.join(' · ');const item=line(message);if(changeOpen){alerts.push(item);if(hasIssue)merged.lastAlert=now.getTime();}else{pending.push({t:stamp,g,line:`• [${stamp.slice(5)}] ${item.slice(2)}`});/* [수정7] 월요일에 받아도 언제 일인지 알도록 날짜 포함 */}logs.push([stamp,changeOpen?'변동':'변동(시간 외)',merged.name,message,url(g)]);for(const r of group){if(!seasonLogs.has(r.season))seasonLogs.set(r.season,[]);seasonLogs.get(r.season).push([stamp,changeOpen?'변동':'변동(시간 외)',g,merged.name,message,url(g),'']);}}
if(notify&&hasIssue&&remindOpen&&(!merged.lastAlert||now.getTime()-merged.lastAlert>=remindMs)&&!(changeOpen&&pending.some(p=>p.g===g))){const hours=Math.floor((now.getTime()-merged.issueSince)/3600000);const msg=[...new Set(issues)].join(' · ')+(hours>=1?` (${hours}시간째 미해결)`:'');reminders.push(line(msg));logs.push([stamp,'재알림',merged.name,msg,url(g)]);for(const r of group){if(!seasonLogs.has(r.season))seasonLogs.set(r.season,[]);seasonLogs.get(r.season).push([stamp,'재알림',g,merged.name,msg,url(g),'']);}merged.lastAlert=now.getTime();}
// 15:00 KST 최종 점검: 감시 ON + 시즌 ON + 미해결 상태만, 상품별 하루 한 번.
if(notify&&urgentOpen&&hasIssue&&merged.lastUrgentDate!==kst.date){
  const summary=[...new Set(issues)].join(' · ');
  urgents.push(line(`🚨 *15시 MD 최종 확인 필요* — ${summary}`));
  urgentGoods.push(g);
}
// [수정58] 재고 적음: F열 체크 + 알림 ON 상품만. 새로 LOW_STOCK개 이하가 된 사이즈만 한 번 알림. [수정59] 사용자 요청: 시간 제한 없이 바로 알림 (밤·주말 포함)
{const lowOn=notify&&group.some(r=>r.raw[LOW_COL]===true||truth(r.raw[LOW_COL]));
 const curLow=merged.status==='SALE'?Object.entries(cur.remain||{}).filter(([k,q])=>merged.sizes[k]&&q>0&&q<=LOW_STOCK&&group.some(r=>watched(r.w,k))).map(([k])=>k):[];
 const oldLow=(old?.low||[]).filter(k=>curLow.includes(k));
 if(!lowOn)merged.low=[];
 else{const fresh=curLow.filter(k=>!oldLow.includes(k));
   if(fresh.length){const msg=`📦 재고 ${LOW_STOCK}개 이하 — `+fresh.map(k=>`${k} ${cur.remain[k]}개`).join(' · ');lowAlerts.push(line(msg));lowGoods.push([g,oldLow]);logs.push([stamp,'재고 적음',merged.name,msg,url(g)]);merged.low=curLow;}
   else merged.low=curLow;}}
nextState.set(g,{old:merged,cache:cur.cache});for(const r of group){const keys=Object.keys(merged.sizes||{}).filter(k=>watched(r.w,k));const sold=merged.status==='GONE'?[]:keys.filter(k=>!merged.sizes[k]);const available=merged.status==='GONE'?[]:keys.filter(k=>merged.sizes[k]);const status=merged.status==='SALE'&&sold.length?'사이즈 품절':ko[merged.status]||merged.status;r.out=[merged.name,(merged.status==='SALE'&&!sold.length?'✅ ':'🚫 ')+status,sold.join(', '),available.join(', '),merged.issueSince?fmt(new Date(merged.issueSince)):'',merged.lastAlert?fmt(new Date(merged.lastAlert)):'',stamp];}}
// 좋아요_현황 스냅샷에서 최근 수집값 읽기 (기록 탭은 절대 초기화하지 않음).
const snapshotRows=await read("'좋아요_현황'!A2:J");
const latestLikes=new Map();
for(const line of snapshotRows){
  const code=String(line[0]||'').trim();
  if(/^\d{5,}$/.test(code))latestLikes.set(code,line);
}
let latestUpdated=0;
console.log(`[진단] 좋아요 최신 스냅샷 ${latestLikes.size}개 로드`);
// 26FW는 품절 현황 전용. 좋아요 원본 기록은 별도 26FW_30분기록 탭에만 누적.
// 기존 26FW 행 순서는 바꾸지 않는다. 상품번호 중복은 최초 행만 갱신한다. [수정49] 상품등록에 없는 상품 줄만 지운다.
for(const season of allSeasons){
  const title=season;
  const previous=await read(`'${title}'!A2:O`);
  const previousIndex=new Map();
  previous.forEach((r,i)=>{const g=String(r[0]||'').trim();if(g&&!previousIndex.has(g))previousIndex.set(g,i);});
  const updates=[];
  const registered=new Map(productRows.filter(r=>r.season===season&&r.goodsNo).map(r=>[r.goodsNo,r]));
  const codes=[...new Set([...previousIndex.keys(),...registered.keys()])].filter(g=>/^\d{5,}$/.test(g));
  const stale=[]; // [수정49] '미등록 (기존 데이터)' 줄 (상품등록에서 빠진 상품)
  for(const goodsNo of codes){
    const r=registered.get(goodsNo);
    const cur=nextState.get(goodsNo)?.old||fetched.get(goodsNo);
    const isActive=!!r&&seasonMap.get(season)===true; // [수정21] 시즌 ON이면 D열과 상관없이 지금 값으로 갱신
    const keys=cur&&r?Object.keys(cur.sizes||{}).filter(k=>watched(r.w,k)):[];
    const sold=cur&&cur.status!=='GONE'?keys.filter(k=>!cur.sizes[k]):[];
    const available=cur&&cur.status!=='GONE'?keys.filter(k=>cur.sizes[k]):[];
    const prior=previousIndex.has(goodsNo)?previous[previousIndex.get(goodsNo)]:[];
    const status=!r?'미등록 (기존 데이터)':!seasonMap.get(season)?'⏸ 시즌 OFF':!cur||cur.error?'대기 / 조회 실패':(cur.status==='SALE'&&sold.length?'사이즈 품절':ko[cur.status]||cur.status)+(r.enabled?'':' (알림 OFF)');
    // [수정10] 감시 ON이고 이번에 조회 성공한 상품은 "지금 값"을 그대로 씁니다. (비어 있어도!)
    //   예전 코드는 값이 비면 이전 값(prior)으로 채워서, 재입고되어 품절 옵션이 없어져도
    //   E열 '품절 옵션'과 G열 '문제 발생 시각'이 옛날 값으로 계속 남아 있었습니다.
    //   감시 OFF/조회 실패 상품은 예전처럼 마지막으로 알던 값을 유지합니다.
    const fresh=isActive&&!!cur&&!cur.error;
    const keepOr=(nowVal,priorVal)=>fresh?nowVal:(nowVal||priorVal||'');
    const v=[goodsNo,cur?.name||r?.enteredName||prior[1]||'',(isActive&&r.enabled)?'ON':'OFF',status,keepOr(sold.join(', '),prior[4]),keepOr(available.join(', '),prior[5]),keepOr(cur?.issueSince?fmt(new Date(cur.issueSince)):'',prior[6]),keepOr(cur?.lastAlert?fmt(new Date(cur.lastAlert)):'',prior[7]),isActive?stamp:prior[8]||'',...(function(){const l=latestLikes.get(goodsNo);if(!l)return [prior[9]??'',prior[10]??'',prior[11]??'',prior[12]??'',prior[13]??''];latestUpdated++;return [l[4]??prior[9]??'',l[5]??prior[10]??'',l[6]??prior[11]??'',l[8]??prior[12]??'',l[9]??prior[13]??''];})(),(function(){const l=latestLikes.get(goodsNo);return l?(String(l[2]||'')+' '+String(l[3]||'')).trim():prior[14]??'';})()];
    if(!r&&registered.size){stale.push(previousIndex.get(goodsNo)+2);continue;} // [수정49] 상품등록에 없는 상품 줄은 지움
    if(previousIndex.has(goodsNo))updates.push({row:previousIndex.get(goodsNo)+2,v});
    else {const row=previous.length+2;previousIndex.set(goodsNo,previous.length);previous.push(v);updates.push({row,v});}
  }
  for(let i=0;i<updates.length;i+=100){
    const data=updates.slice(i,i+100).map(u=>({range:`'${title}'!A${u.row}:O${u.row}`,values:[u.v]}));
    await sheets.spreadsheets.values.batchUpdate({spreadsheetId:ID,requestBody:{valueInputOption:'RAW',data}});
  }
  // [수정49] 상품등록에 없는 상품 줄 삭제 (아래쪽부터). 안전장치: 상품등록을 못 읽었거나 지울 줄이 등록 상품 수보다 많으면 지우지 않음
  if(stale.length&&registered.size&&stale.length<=registered.size){
    const sid=byName.get(title);
    if(sid!==undefined){
      const reqs=[...stale].sort((a,b)=>b-a).map(row=>({deleteDimension:{range:{sheetId:sid,dimension:'ROWS',startIndex:row-1,endIndex:row}}}));
      await sheets.spreadsheets.batchUpdate({spreadsheetId:ID,requestBody:{requests:reqs}});
      console.log(`${season} 품절 현황: 상품등록에 없는 상품 ${stale.length}줄 삭제`);
    }
  }else if(stale.length)console.warn(`[경고] ${season} 미등록 줄 ${stale.length}개 — 안전장치로 지우지 않음`);
  console.log(`${season} 품절 현황: 기존 행 보존, ${updates.length}개 상품 연결/갱신, 좋아요 최신값 ${latestUpdated}개 갱신`);
}
// Keep prior rows for excluded products, remove rows for deleted products only.
// 상태 저장은 Slack 긴급 알림 전송 결과를 반영한 후 수행한다.
const webhook=process.env.SLACK_WEBHOOK_STOCK||process.env.SLACK_WEBHOOK_URL||'';
// 품절 슬랙 보내기. 30줄씩 나눠서 보냄. 성공하면 true.
async function send(title,lines,anytime=false){ // [수정59] anytime=true면 시간 제한 없이 (재고 5개 이하 알림만)
  if(!lines.length)return true;
  // [수정12] 마지막 안전장치: 어떤 경로로 호출되든 품절 허용 시간이 아니면 절대 보내지 않음.
  //   false를 돌려주면 대기열(pending)은 지워지지 않고 다음 평일 업무시간까지 남습니다.
  if(!anytime&&!alertAllowed(currentTime())){console.warn(`[차단] 품절 알림 시간 아님 → 미발송: ${title}`);return false;}
  if(DRY_RUN){console.log(`[DRY-RUN] 품절 채널로 보냈을 메시지:\n${title}\n${lines.join('\n')}\n${runFooter()}`);return true;}
  if(!webhook){console.warn('Slack Webhook 없음: 알림 미발송');return false;}
  for(let i=0;i<lines.length;i+=30){
    const isLast=i+30>=lines.length;
    // [수정2] 마지막 조각 끝에 "누가 보냈는지" 한 줄
    const text=(i===0?title+'\n':'')+lines.slice(i,i+30).join('\n')+(isLast?'\n'+runFooter():'');
    const res=await fetch(webhook,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,unfurl_links:false})});
    if(!res.ok){console.error(`Slack 오류 HTTP ${res.status}`);return false;}
  }
  return true;
}
// [수정6] 대기알림은 30건만 보내고 나머지를 "…외 N건"으로 버리던 것을 → 전부 보냄
//   (send()가 30줄씩 나눠 여러 메시지로 보내줍니다)
let delivered=[];if(changeOpen&&pending.length){const held=pending.map(x=>x.line);if(await send(`🌙 *알림 시간 외 변동* (${pending.length}건)`,held)){delivered=pending;pending=[];}}
await send(`🔔 *무신사 상품 변동* (${alerts.length}건)`,alerts);
// [수정58] 재고 적음 알림. 못 보내면 다음 회차에 다시 알리도록 이전 값으로 되돌림
if(lowAlerts.length&&!(await send(`📦 *재고 ${LOW_STOCK}개 이하* (${lowAlerts.length}건)`,lowAlerts,true))){for(const [g,prev] of lowGoods){const item=nextState.get(g);if(item?.old)item.old.low=prev;}}await send(`⏰ *아직 해결 안 된 상품* (${reminders.length}건)`,reminders);
const urgentDelivered=await send(`🚨 *15:00 MD 승인/조치 최종 확인* (${urgents.length}건)`,urgents);
if(urgentDelivered&&urgents.length){for(const g of urgentGoods){const item=nextState.get(g);if(item?.old)item.old.lastUrgentDate=kst.date;}
  const urgentLog=urgentGoods.map(g=>[stamp,'15시 긴급 점검',nextState.get(g)?.old?.name||g,'미해결 상태 MD 확인 요청',url(g)]);logs.push(...urgentLog);
  for(const g of urgentGoods){for(const season of new Set(grouped.get(g)?.map(r=>r.season)||[]))seasonLogs.set(season,[...(seasonLogs.get(season)||[]),[stamp,'15시 긴급 점검',g,nextState.get(g)?.old?.name||g,'미해결 상태 MD 확인 요청',url(g),'']]);}
}
// [수정8] 상태/대기알림 저장: "먼저 새 값 쓰기 → 남는 아래 줄만 지우기" (중간 실패해도 탭이 텅 비지 않음)
const safeRewrite=async(name,lastCol,values)=>{if(values.length)await put(`'${name}'!A2`,values);await sheets.spreadsheets.values.clear({spreadsheetId:ID,range:`'${name}'!A${values.length+2}:${lastCol}`});};
const all=Array.from(nextState.entries()).map(([g,v])=>[g,JSON.stringify(v.old||null),JSON.stringify(v.cache||null),stamp]);
await safeRewrite(NAMES.state,'D',all);
// 대기 알림은 별도 탭에 저장 (기존 품절_설정 탭은 읽거나 수정하지 않는다).
// [수정7] 최대 100건 → 500건. 넘치면 오래된 것부터 빠지며 로그에 경고. (변동 내용 자체는 품절_알림기록에 이미 남아 있음)
const PENDING_MAX=500;
if(pending.length>PENDING_MAX)console.warn(`[대기알림] ${pending.length}건 중 오래된 ${pending.length-PENDING_MAX}건은 슬랙 대기열에서 빠집니다 (품절_알림기록에는 남아 있음)`);
await safeRewrite(NAMES.pending,'C',pending.slice(-PENDING_MAX).map(p=>[p.t||stamp,p.g,p.line]));
for(const [season,entries] of seasonLogs){if(entries.length)await sheets.spreadsheets.values.append({spreadsheetId:ID,range:`'${NAMES.history}'!A:G`,valueInputOption:'RAW',insertDataOption:'INSERT_ROWS',requestBody:{values:entries.map(x=>[x[0],season,x[1],x[2],x[3],x[4],x[5]])}});}
if(logs.length)await sheets.spreadsheets.values.append({spreadsheetId:ID,range:`'${NAMES.log}'!A:E`,valueInputOption:'RAW',insertDataOption:'INSERT_ROWS',requestBody:{values:logs}});
console.log(`품절 모니터링 완료: ${grouped.size}개 상품, 변동 ${alerts.length}건, 재알림 ${reminders.length}건, 대기 ${pending.length}건`);
}


return main;
})();

// =============== 단일 파일 실행 관리자 ===============
// 예약 실행: 30분마다 품절/시청자 체크. 알림 발송은 KST 평일 업무시간만
// 수동 실행: mode=both/viewer/stock (기본 both)
// [수정20] 탭 이름 정리 (2026-12-09)
//   'XXFW좋아요_현황' → 'XXFW_30분기록', '누적_구매조회' → '일별_판매조회'.
//   옛 이름 탭이 있고 새 이름 탭이 없으면 이름만 바꿈 (sheetId·행·서식 그대로 유지).
//   둘 다 있으면 자동 병합/삭제하지 않고 경고만 남김 (원본 기록 보호).
//   26FW 기록 탭이 옛 이름으로도 새 이름으로도 없으면 중단 (원본 기록 보호).
async function ensureViewerHistoryTab() {
  if (!process.env.VIEWER_SPREADSHEET_ID || !process.env.GOOGLE_SERVICE_ACCOUNT_JSON) return;
  const {google} = require('googleapis');
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({credentials,scopes:['https://www.googleapis.com/auth/spreadsheets']});
  const sheets = google.sheets({version:'v4',auth});
  const spreadsheetId = process.env.VIEWER_SPREADSHEET_ID;
  const result = await sheets.spreadsheets.get({spreadsheetId,fields:'sheets(properties(sheetId,title))'});
  const tabs = result.data.sheets.map(x=>x.properties);
  const titles = new Set(tabs.map(x=>x.title));
  const requests = [];
  for (const t of tabs) {
    const m = OLD_SEASON_LOG_RE.exec(t.title);
    const to = m ? seasonLogSheet(m[1]) : (t.title === OLD_SALES_SHEET ? SALES_SHEET : null);
    if (!to) continue;
    if (titles.has(to)) { console.warn(`[경고] '${t.title}' 탭과 '${to}' 탭이 모두 있어 이름을 바꾸지 않았어요. 옛 탭을 확인해 주세요.`); continue; }
    requests.push({updateSheetProperties:{properties:{sheetId:t.sheetId,title:to},fields:'title'}});
    titles.add(to);
    console.log(`탭 이름 변경: '${t.title}' → '${to}' (기존 기록/행/서식 보존)`);
  }
  if (requests.length) await sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests}});
  if (!titles.has(SHEET_NAME)) {
    // [수정52] 새로 만든 빈 시트(다른 브랜드 첫 실행)는 기록 탭이 없는 게 정상 → 중단하지 않고 각 단계가 탭을 만듦
    const fresh = ![...titles].some((t) => t === '좋아요_현황' || /_30분기록$/.test(t) || OLD_SEASON_LOG_RE.test(t)); // 품절 탭(상품등록 등)은 먼저 생길 수 있어 기준에서 뺌
    if (fresh) { console.log(`[안내] 새 시트로 보여요 (기록 탭 없음) → 필요한 탭을 새로 만듭니다.`); return; }
    throw new Error(`'${SHEET_NAME}' 탭(옛 이름 26FW좋아요_현황)이 없습니다. 원본 기록 보호를 위해 중단합니다.`);
  }
}

async function runIntegrated() {
  const mode = (process.env.MONITOR_MODE || 'auto').toLowerCase();
  const doViewer = mode === 'both' || mode === 'viewer' || mode === 'auto';
  const doStock = mode === 'both' || mode === 'stock' || mode === 'auto';
  const errors = [];
  // [수정2] 실행 정보를 로그 맨 위에 출력 (Actions 로그에서 바로 확인 가능)
  console.log(`[실행정보] 워크플로=${RUN_INFO.workflow} 이벤트=${RUN_INFO.event} mode=${mode} ` +
    `(viewer=${doViewer}, stock=${doStock}) 커밋=${RUN_INFO.sha} run=${RUN_INFO.runId}` +
    `${DRY_RUN ? ' [DRY-RUN: 슬랙 실제 발송 안 함]' : ''}${TEST_NOW ? ` [TEST_NOW=${process.env.TEST_NOW}]` : ''}`);
  console.log(`[실행정보] 지금 품절 슬랙 허용 시간인가? ${isStockSlackTime() ? '예' : '아니오 (좋아요/시청자 알림만 발송)'}`);
  if (doViewer || doStock) await ensureViewerHistoryTab();
  if (doViewer) {
    try { await main(); } catch (e) { console.error('[시청자 모니터링 실패]', e); errors.push(e); }
  }
  if (doStock) {
    try { await runStockMonitor(); } catch (e) { console.error('[품절 모니터링 실패]', e); errors.push(e); }
  }
  if (errors.length) process.exitCode = 1;
}
if (require.main === module) runIntegrated().catch(e => { console.error(e); process.exitCode = 1; });
else module.exports = { buildSalesFlow, collectWatchdog }; // [수정63][수정64] 미리보기·검사용
