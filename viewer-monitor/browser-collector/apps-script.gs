/**
 * ============================================================
 * 무신사 크롬 수집 — "받는 쪽" (구글 시트 Apps Script)
 * ============================================================
 * 설치 위치: 모니터링 스프레드시트(좋아요_현황, 상품등록 탭이 있는 시트)
 *            → 메뉴 [확장 프로그램] → [Apps Script] 에 이 코드 전체를 붙여 넣기
 *
 * 하는 일 (크롬 수집 스크립트와 대화하는 창구):
 *   doGet  : 크롬에게 "이번에 확인할 상품번호 목록"을 알려 줌 (시트에서 읽기만 함)
 *   doPost : 크롬이 확인한 결과를 '브라우저_수집' 탭에 통째로 덮어씀
 *            → GitHub 자동 실행(collect_viewers.js)이 이 탭을 읽어서 기존 탭들에 기록
 *
 * 보안:
 *   아무나 이 주소로 데이터를 넣지 못하게 "비밀 키"를 확인합니다.
 *   비밀 키는 코드에 적지 않고 [프로젝트 설정 → 스크립트 속성] SHARED_KEY 에 보관합니다.
 *   처음 한 번 setupKey() 를 실행하면 키가 자동으로 만들어집니다.
 *
 * 개인정보: 상품번호·보는 사람 수·재고 상태만 다룹니다. 고객 정보는 없습니다.
 * ============================================================
 */

const BROWSER_SHEET = '브라우저_수집';
const HEADER = ['상품번호', '수집시각', '보는 사람 수', '상세·옵션·재고(JSON)', '오류'];
const CELL_LIMIT = 49000; // 구글 시트 한 칸에 넣을 수 있는 글자 수(50,000) 안쪽으로 제한

// ─────────────────────────────────────────────────────────
// [처음 한 번만 실행] 비밀 키 만들기
//   편집기 위쪽 함수 선택 칸에서 setupKey 를 고르고 ▶실행 → 아래 [실행 로그]에 키가 나옵니다.
//   그 키를 크롬 수집 스크립트 첫 실행 때 입력하면 됩니다.
// ─────────────────────────────────────────────────────────
function setupKey() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('SHARED_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, ''); // 무작위 32글자
    props.setProperty('SHARED_KEY', key);
  }
  Logger.log('비밀 키 (크롬 수집 스크립트에 입력하세요): ' + key);
}

// ─────────────────────────────────────────────────────────
// doGet: 확인할 상품번호 목록 알려 주기
//   viewerCodes : 보는 사람 수를 볼 상품 (좋아요_현황 탭 = 브랜드 목록에 있던 상품)
//   stockCodes  : 품절(옵션·재고)까지 볼 상품 (상품등록 중 시즌설정 ON인 시즌 상품 전부)
//   detailCodes : 판매 상태만 볼 상품 (품절_추적 탭 = 목록에서 사라진 상품)
// ─────────────────────────────────────────────────────────
function doGet(e) {
  if (!checkKey_(e && e.parameter && e.parameter.key)) return json_({ ok: false, error: '비밀 키가 맞지 않아요' });
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const stock = readStockCodes_(ss);
  const comp = readCompetitorCodes_(ss);
  return json_({
    ok: true,
    // [2026-12-09] 보는 사람 수: 브랜드 목록 + 상품등록(시즌 ON) + 경쟁상품 / 상세·재고: 상품등록(시즌 ON) + 경쟁상품
    viewerCodes: uniq_([].concat(readCodes_(ss, '좋아요_현황', 'A2:A'), stock, comp)),
    stockCodes: uniq_([].concat(stock, comp)),
    detailCodes: readCodes_(ss, '품절_추적', 'A2:A'),
  });
}

// ─────────────────────────────────────────────────────────
// doPost: 크롬이 보낸 결과를 '브라우저_수집' 탭에 덮어쓰기
//   받는 모양: { key, collectedAt, items: [{ code, viewers, stock, error }] }
// ─────────────────────────────────────────────────────────
function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: '받은 데이터가 JSON이 아니에요' });
  }
  if (!checkKey_(body.key)) return json_({ ok: false, error: '비밀 키가 맞지 않아요' });

  const items = Array.isArray(body.items) ? body.items : [];
  const t = String(body.collectedAt || new Date().toISOString());
  const rows = items
    .filter((it) => /^\d{5,}$/.test(String(it.code)))
    .map((it) => {
      let stockText = it.stock ? JSON.stringify(it.stock) : '';
      if (stockText.length > CELL_LIMIT) stockText = JSON.stringify({ error: '데이터가 너무 커서 저장 못 함' });
      return [String(it.code), t, typeof it.viewers === 'number' ? it.viewers : '', stockText, String(it.error || '')];
    });

  // 같은 순간에 두 번 들어와도 섞이지 않게 잠금
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(BROWSER_SHEET) || ss.insertSheet(BROWSER_SHEET);
    const values = [HEADER].concat(rows);
    sheet.clearContents();
    const range = sheet.getRange(1, 1, values.length, HEADER.length);
    range.setNumberFormat('@'); // 글자 그대로 저장 (날짜·숫자로 멋대로 바뀌지 않게)
    range.setValues(values);
  } finally {
    lock.releaseLock();
  }
  return json_({ ok: true, count: rows.length });
}

// ===== 아래는 도우미 함수 =====

// 비밀 키 확인
function checkKey_(key) {
  const saved = PropertiesService.getScriptProperties().getProperty('SHARED_KEY');
  return !!saved && String(key || '') === saved;
}

// 탭의 한 열에서 상품번호(5자리 이상 숫자)만 모으기
function readCodes_(ss, tabName, a1) {
  const sh = ss.getSheetByName(tabName);
  if (!sh) return [];
  const vals = sh.getRange(a1).getValues();
  const out = [];
  vals.forEach((r) => {
    const code = String(r[0]).trim();
    if (/^\d{5,}$/.test(code)) out.push(code);
  });
  return Array.from(new Set(out));
}

// 품절 감시 대상: 상품등록에서 시즌설정 ON인 시즌의 상품 전부 (D열은 슬랙 알림 ON/OFF만 뜻함, 2026-12-09)
//   (collect_viewers.js 품절 모니터와 같은 규칙)
function readStockCodes_(ss) {
  const truth = (v) => v === true || /^(예|y|yes|o|true|on|1)$/i.test(String(v || '').trim());
  const seasonSheet = ss.getSheetByName('시즌설정');
  const regSheet = ss.getSheetByName('상품등록');
  if (!seasonSheet || !regSheet) return [];
  const seasonOn = {};
  seasonSheet.getRange('A2:B').getValues().forEach((r) => {
    const s = String(r[0] || '').trim().toUpperCase();
    if (s) seasonOn[s] = truth(r[1]);
  });
  const out = [];
  regSheet.getRange('A2:D').getValues().forEach((r) => {
    const season = String(r[0] || '').trim().toUpperCase();
    const code = String(r[1] || '').trim();
    if (/^\d{5,}$/.test(code) && seasonOn[season] === true) out.push(code); // [2026-12-09] D열은 알림만 → 시즌 ON이면 모두 수집
  });
  return Array.from(new Set(out));
}

// 경쟁상품 탭: A 상품코드, F 시작일, G 종료일, H 수집(OFF면 제외, 비우거나 ON이면 포함) (2026-12-09)
function readCompetitorCodes_(ss) {
  const sh = ss.getSheetByName('경쟁상품');
  if (!sh || sh.getLastRow() < 2) return [];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const asDate = (v) => (v instanceof Date ? v : (String(v || '').trim() ? new Date(String(v).trim().replace(/[./]/g, '-')) : null));
  const out = [];
  sh.getRange(2, 1, sh.getLastRow() - 1, 8).getValues().forEach((r) => {
    const code = String(r[0]).trim();
    if (!/^\d{5,}$/.test(code)) return;
    if (r[7] === false || /^(false|off|n|no|아니오|x)$/i.test(String(r[7]).trim())) return;
    const st = asDate(r[5]), en = asDate(r[6]);
    if (st && !isNaN(st) && st > new Date()) return;
    if (en && !isNaN(en) && en < today) return;
    out.push(code);
  });
  return out;
}

function uniq_(arr) {
  return Array.from(new Set(arr));
}

// JSON으로 답하기
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
