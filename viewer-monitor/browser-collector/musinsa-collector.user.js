// ==UserScript==
// @name         무신사 보는사람수·품절 크롬 수집기 (코드그라피)
// @namespace    codegraphy-musinsa-monitor
// @version      1.3.2
// @description  열어 둔 무신사 탭에서 30분마다 보는 사람 수·판매 상태·옵션 재고·누적 구매/조회 수·가격/카테고리/리뷰/배송을 확인해 구글 시트로 보냅니다.
// @match        https://www.musinsa.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      goods-detail.musinsa.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

// ============================================================
// 이 스크립트가 하는 일 (2026-11-18 작성)
//   1) 1분마다 "이번 30분 칸(예: 14:00~14:29) 수집을 했나?" 확인
//   2) 안 했으면 구글 시트(Apps Script)에게 확인할 상품번호 목록을 받아서
//   3) 상품마다 보는 사람 수 / 판매 상태 / 옵션별 재고를 무신사에 물어보고
//   4) 결과를 구글 시트 '브라우저_수집' 탭으로 보냅니다.
//   → GitHub 자동 실행(collect_viewers.js)이 그 탭을 읽어 기존 탭들에 기록하고 슬랙 알림을 보냅니다.
//
// 왜 크롬에서 하나?
//   무신사 상품 상세 서버는 프로그램(GitHub 서버, Node)이 보낸 요청을 403으로 막지만,
//   사람이 쓰는 크롬에서는 정상으로 답해 줍니다. 그래서 "진짜 내 크롬"이 대신 확인합니다.
//
// 무신사 서버 배려:
//   30분에 한 번만, 상품 사이에 간격(PRODUCT_GAP_MS)을 두고 천천히 확인합니다.
//   처음부터 계속 403(차단)이 나오면 그 회차는 바로 멈추고 30분 뒤에 다시 시도합니다.
//
// 비밀 키·주소는 코드에 적지 않고, 처음 실행할 때 입력받아 Tampermonkey 저장소에 보관합니다.
// 개인정보: 상품번호와 상품 상태만 다룹니다. 로그인 정보·고객 정보는 읽지도 보내지도 않습니다.
// ============================================================

(function () {
  'use strict';

  // ===== 설정 (필요하면 숫자만 바꾸세요) =====
  const SLOT_MIN = 30;                 // 몇 분마다 한 번 수집할지
  const CHECK_EVERY_MS = 60 * 1000;    // "할 차례인가?"를 확인하는 간격 (1분)
  const LOCK_TTL_MS = 15 * 60 * 1000;  // 다른 탭이 수집 중이라고 보는 최대 시간 (탭 여러 개 대비)
  const PRODUCT_GAP_MS = 800;          // 상품과 상품 사이 쉬는 시간 (서버 배려)
  const BLOCK_STOP = 5;                // 처음부터 403이 이만큼 연속이면 이번 회차 중단
  const API = 'https://goods-detail.musinsa.com/api2/goods/';
  // ===========================================

  // 같은 탭에서 페이지를 옮겨도 같은 이름표를 쓰도록 sessionStorage에 보관
  const TAB_ID = sessionStorage.getItem('cgMonitorTabId') || Math.random().toString(36).slice(2);
  sessionStorage.setItem('cgMonitorTabId', TAB_ID);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[무신사 수집]', ...a);
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  let running = false;

  // ─────────────────────────────────────────────────────────
  // 화면 오른쪽 아래 작은 상태 표시 (잘 돌아가는지 눈으로 확인용)
  // ─────────────────────────────────────────────────────────
  const badge = document.createElement('div');
  badge.style.cssText =
    'position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:6px 10px;border-radius:8px;' +
    'font:12px/1.4 sans-serif;color:#fff;background:rgba(40,40,40,.85);pointer-events:none;max-width:320px';
  document.body.appendChild(badge);
  function setBadge(text, color) {
    badge.textContent = '수집기: ' + text;
    badge.style.background = color || 'rgba(40,40,40,.85)';
  }
  const lastMsg = GM_getValue('lastMsg', '대기 중');
  setBadge(lastMsg);

  // ─────────────────────────────────────────────────────────
  // 설정값(웹 앱 주소, 비밀 키) 읽기 — 없으면 입력창을 띄움
  // ─────────────────────────────────────────────────────────
  function getConfig(force) {
    let url = GM_getValue('webAppUrl', '');
    let key = GM_getValue('sharedKey', '');
    if (force || !url) {
      const v = prompt('[무신사 수집기] Apps Script 웹 앱 주소를 붙여 넣어 주세요\n(https://script.google.com/macros/s/..../exec)', url);
      if (v === null) return null;
      url = v.trim();
      GM_setValue('webAppUrl', url);
    }
    if (force || !key) {
      const v = prompt('[무신사 수집기] 비밀 키를 붙여 넣어 주세요\n(Apps Script에서 setupKey 실행 로그에 나온 값)', key);
      if (v === null) return null;
      key = v.trim();
      GM_setValue('sharedKey', key);
    }
    // 회사(구글 워크스페이스) 계정은 주소에 /a/macros/회사도메인/ 이 들어가서 두 모양 모두 허용 [1.0.1]
    if (!/^https:\/\/script\.google\.com\/(a\/macros\/[^/]+|macros)\/s\/[^/]+\/exec$/.test(url) || !key) {
      setBadge('설정이 올바르지 않아요 (Tampermonkey 메뉴 → 설정 다시 입력)', '#b00020');
      return null;
    }
    return { url, key };
  }

  // ─────────────────────────────────────────────────────────
  // 인터넷 요청 도우미
  //   gm()        : Tampermonkey 전용 요청 (구글 시트와 대화할 때, 무신사 예비 방법)
  //   pageFetch() : 무신사 페이지가 스스로 하는 것과 같은 방식의 요청 (1순위)
  // ─────────────────────────────────────────────────────────
  function gm(method, url, body, contentType) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers: body ? { 'Content-Type': contentType || 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
        data: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        timeout: 30000,
        onload: (r) => resolve({ status: r.status, text: r.responseText || '' }),
        onerror: () => resolve({ status: 0, text: '', err: '네트워크 오류' }),
        ontimeout: () => resolve({ status: 0, text: '', err: '시간 초과' }),
      });
    });
  }

  async function pageFetch(url, opts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await pageWindow.fetch(url, { ...opts, signal: controller.signal });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      return { status: 0, text: '', err: e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  // 무신사에 물어보는 방법 3가지를 차례로 시도하고, 되는 방법을 이번 회차 동안 계속 씁니다.
  //   page-cookie : 페이지 방식 + 쿠키 같이 보냄 / page : 페이지 방식 쿠키 없이 / gm : Tampermonkey 방식
  const MODES = ['page-cookie', 'page', 'gm'];
  let modeIdx = 0;
  const stat = { ok: 0, blocked: 0 };

  async function callWith(mode, method, url, body) {
    if (mode === 'gm') return gm(method, url, body);
    return pageFetch(url, {
      method,
      credentials: mode === 'page-cookie' ? 'include' : 'omit',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function musinsa(method, url, body) {
    let last = { status: 0, text: '', err: '시도 안 함' };
    for (let i = modeIdx; i < MODES.length; i++) {
      let r = await callWith(MODES[i], method, url, body);
      if ([429, 500, 502, 503, 504].includes(r.status)) { // 잠깐 혼잡 → 한 번만 다시
        await sleep(1500);
        r = await callWith(MODES[i], method, url, body);
      }
      last = r;
      if (r.status !== 0 && r.status !== 403) {           // 응답을 받았음 (404 같은 정상 응답 포함)
        if (i !== modeIdx) { modeIdx = i; log('접속 방식 변경 →', MODES[i]); }
        stat.ok++;
        return r;
      }
    }
    if (last.status === 403) stat.blocked++;
    return last;
  }

  const parse = (text) => { try { return JSON.parse(text); } catch (e) { return null; } };

  // ─────────────────────────────────────────────────────────
  // 상품 하나 확인하기
  // ─────────────────────────────────────────────────────────
  // 보는 사람 수
  async function getViewers(code) {
    const r = await musinsa('GET', `${API}${code}/page-view`);
    const n = parse(r.text)?.data?.goodsPageViewCount;
    if (r.status === 200 && typeof n === 'number') return { viewers: n };
    return { viewers: null, err: `보는사람수 ${r.status || r.err}` };
  }

  // 판매 상태 (+ full이면 옵션·재고까지). collect_viewers.js가 예전에 직접 하던 것과 같은 순서입니다.
  async function getStock(code, full) {
    // ① 상품 상세: 판매 상태, 전체 품절 여부, 상품명
    const dr = await musinsa('GET', `${API}${code}`);
    if (dr.status === 404) return { gone: true };
    if (dr.status !== 200) return { error: `상세 ${dr.status || dr.err}` };
    const d = parse(dr.text)?.data;
    if (!d) return { gone: true };
    const detail = { goodsNm: d.goodsNm, goodsSaleType: d.goodsSaleType, isOutOfStock: !!d.isOutOfStock };
    // [1.2.0] 같은 응답에 이미 들어 있는 값 — 추가 요청 없이 같이 보냄 (collect_viewers.js가 '누적_구매조회' 탭에 기록)
    const gp = d.goodsPrice || {};
    const cat = d.category || {};
    const dd = d.domesticDelivery || {};
    detail.price = { normal: gp.normalPrice ?? null, sale: gp.salePrice ?? null, discountRate: gp.discountRate ?? null, final: gp.finalPrice ?? null };
    detail.category = { code: cat.categoryDepth2Code || cat.categoryDepth1Code || null, name: cat.categoryDepth2Name || cat.categoryDepth1Name || null,
      // [1.3.0] 무신사 화면의 카테고리 단계 (대 > 중 > 소) — 없는 단계는 null
      d1Code: cat.categoryDepth1Code || null, d1Name: cat.categoryDepth1Name || null,
      d2Code: cat.categoryDepth2Code || null, d2Name: cat.categoryDepth2Name || null,
      d3Code: cat.categoryDepth3Code || null, d3Name: cat.categoryDepth3Name || null };
    detail.brand = { code: d.brandInfo?.brand || d.brand || null, name: d.brandInfo?.brandName || null }; // [1.3.0] 브랜드 (경쟁 상품 구분용)
    detail.labels = (d.labels || []).map((x) => x && x.name).filter(Boolean);       // 무신사가 붙이는 딱지 (세일·단독 등)
    // [1.3.1] 딱지 색: 무신사는 행사 딱지(결산 빅세일 등)에만 배경색을 넣음 → collect_viewers.js가 행사만 골라냄
    detail.labelInfo = (d.labels || []).filter((x) => x && x.name).map((x) => ({ code: x.code || null, name: x.name, bg: x.backgroundColor || '' }));
    detail.review = { count: d.goodsReview?.totalCount ?? null, score: d.goodsReview?.satisfactionScore ?? null };
    detail.delivery = { type: dd.deliveryType || null, release: dd.willReleaseDate || null, arrival: dd.willArrivalDate || null };
    detail.soonOutOfStock = !!d.isSoonOutOfStock;                                     // 품절임박 표시
    if (!full) return { detail };

    // ② 옵션 목록 (색상/사이즈 이름과 옵션 번호)
    const saleType = d.goodsSaleType || 'SALE';
    const or = await musinsa('GET', `${API}${code}/options?goodsSaleType=${encodeURIComponent(saleType)}`);
    if (or.status !== 200) return { error: `옵션 ${or.status || or.err}` };
    const items = (parse(or.text)?.data?.optionItems || []).map((x) => ({
      no: x.no,
      optionValues: (x.optionValues || []).map((v) => ({ name: v.name })),
      managedCode: x.managedCode,
      optionValueNos: x.optionValueNos || [],
      activated: x.activated,
      isDeleted: !!x.isDeleted,
    }));

    // ③ 옵션별 재고
    const live = items.filter((x) => !x.isDeleted);
    let inventory = [];
    if (live.length) {
      const ir = await musinsa('POST', `${API}${code}/options/v2/prioritized-inventories`, {
        optionValueNos: live.flatMap((x) => x.optionValueNos),
      });
      if (ir.status !== 200) return { error: `재고 ${ir.status || ir.err}` };
      inventory = (parse(ir.text)?.data || []).map((x) => ({ productVariantId: x.productVariantId, outOfStock: x.outOfStock, remainQuantity: typeof x.remainQuantity === "number" ? x.remainQuantity : null })); // [1.3.2] 남은 수량
    }
    return { detail, options: items, inventory };
  }

  // 누적 구매수·누적 조회수 [1.1.0]
  //   → stock.stat 에 넣어 보내면 collect_viewers.js 가 '누적_구매조회' 탭에 하루 한 줄로 기록합니다.
  //   실패해도 다른 값(보는 사람 수·품절)에는 영향 없이 그냥 빠집니다.
  async function getStat(code) {
    const r = await musinsa('GET', `${API}${code}/stat`);
    const d = parse(r.text)?.data;
    if (r.status !== 200 || !d) return null;
    const buy = typeof d.purchaseTotal === 'number' ? d.purchaseTotal : null;
    const view = typeof d.pageViewTotal === 'number' ? d.pageViewTotal : null;
    return buy === null && view === null ? null : { purchaseTotal: buy, pageViewTotal: view };
  }

  // ─────────────────────────────────────────────────────────
  // 한 회차 수집
  // ─────────────────────────────────────────────────────────
  async function runOnce(cfg, keepLockAlive) {
    // 1) 확인할 상품번호 목록 받기
    const lr = await gm('GET', `${cfg.url}?key=${encodeURIComponent(cfg.key)}`);
    const lists = parse(lr.text);
    if (!lists || !lists.ok) throw new Error(`상품 목록 받기 실패 (${lists?.error || lr.status || lr.err})`);
    const viewerSet = new Set(lists.viewerCodes || []);
    const stockSet = new Set(lists.stockCodes || []);
    const codes = [...new Set([...(lists.viewerCodes || []), ...(lists.stockCodes || []), ...(lists.detailCodes || [])])];
    if (!codes.length) throw new Error('확인할 상품이 0개예요');

    // 2) 상품마다 확인
    modeIdx = 0;
    stat.ok = 0;
    stat.blocked = 0;
    const items = [];
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      setBadge(`수집 중 ${i + 1}/${codes.length}`, '#1565c0');
      keepLockAlive();
      const item = { code, viewers: null, stock: null, error: '' };
      if (viewerSet.has(code)) {
        const v = await getViewers(code);
        item.viewers = v.viewers;
        if (v.err) item.error = v.err;
      }
      // 판매 상태는 모든 상품, 옵션·재고는 품절 감시 대상만
      item.stock = await getStock(code, stockSet.has(code));
      // 누적 구매·조회 [1.1.0]: 상세가 정상으로 온 상품만 (삭제·오류 상품은 건너뜀)
      if (item.stock && item.stock.detail) {
        const st = await getStat(code);
        if (st) item.stock.stat = st;
      }
      items.push(item);

      // 처음부터 계속 막히면 서버를 괴롭히지 않도록 바로 중단
      if (stat.ok === 0 && stat.blocked >= BLOCK_STOP) {
        throw new Error('무신사가 요청을 막고 있어요(403). 무신사 페이지를 한 번 새로고침해 주세요.');
      }
      await sleep(PRODUCT_GAP_MS);
    }

    // 3) 구글 시트로 보내기
    const body = JSON.stringify({ key: cfg.key, collectedAt: new Date().toISOString(), items });
    const pr = await gm('POST', cfg.url, body, 'text/plain;charset=utf-8');
    const pj = parse(pr.text);
    if (!pj || !pj.ok) throw new Error(`시트로 보내기 실패 (${pj?.error || pr.status || pr.err})`);
    return { count: pj.count, viewersOk: items.filter((x) => typeof x.viewers === 'number').length, total: items.length };
  }

  // ─────────────────────────────────────────────────────────
  // 30분 칸마다 한 번만 실행 (탭이 여러 개여도 한 탭만 수집)
  // ─────────────────────────────────────────────────────────
  const slotOf = (ms) => Math.floor(ms / (SLOT_MIN * 60000));
  const hhmm = (d) => d.toTimeString().slice(0, 5);

  async function tick(force) {
    if (running) return;
    const slot = slotOf(Date.now());
    if (!force && GM_getValue('doneSlot', -1) === slot) return; // 이번 칸은 이미 끝남

    // 다른 탭이 수집 중이면 양보
    const lock = GM_getValue('lock', null);
    if (lock && lock.id !== TAB_ID && Date.now() - lock.t < LOCK_TTL_MS) return;
    GM_setValue('lock', { id: TAB_ID, t: Date.now() });
    await sleep(1500 + Math.random() * 1500); // 두 탭이 동시에 잡는 경우 대비해 잠깐 기다렸다 재확인
    const again = GM_getValue('lock', null);
    if (!again || again.id !== TAB_ID) return;

    const cfg = getConfig(false);
    if (!cfg) { GM_setValue('lock', null); return; }

    running = true;
    try {
      const r = await runOnce(cfg, () => GM_setValue('lock', { id: TAB_ID, t: Date.now() }));
      const msg = `${hhmm(new Date())} 수집 완료 (${r.total}개 · 보는사람 ${r.viewersOk}개)`;
      GM_setValue('lastMsg', msg);
      setBadge(msg, 'rgba(27,94,32,.9)');
      log(msg);
    } catch (e) {
      const msg = `${hhmm(new Date())} 실패: ${e.message}`;
      GM_setValue('lastMsg', msg);
      setBadge(msg, '#b00020');
      log(msg);
    } finally {
      GM_setValue('doneSlot', slot); // 성공이든 실패든 이번 칸은 끝. 다음 30분 칸에 다시 시도
      GM_setValue('lock', null);
      running = false;
    }
  }

  // Tampermonkey 아이콘 메뉴에 버튼 추가
  GM_registerMenuCommand('지금 바로 수집', () => tick(true));
  GM_registerMenuCommand('설정 다시 입력 (주소·비밀 키)', () => getConfig(true));

  // 시작: 바로 한 번 확인하고, 그 뒤로 1분마다 확인
  setTimeout(() => tick(false), 5000);
  setInterval(() => tick(false), CHECK_EVERY_MS);
})();
