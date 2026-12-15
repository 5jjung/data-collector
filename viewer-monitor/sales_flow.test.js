// [수정63] 판매 흐름 알림 계산 점검: node sales_flow.test.js (슬랙·시트 안 건드림)
process.env.BRAND_LABEL = '키뮤어';
const assert = require('node:assert');
const { buildSalesFlow } = require('./collect_viewers.js');
// 30분기록 줄: A 상품번호, B 상품명, C 날짜, D 시간, E 보는 사람, I 구분, K 누적 구매수, O 할인율, P 최종가, X 카테고리, Z 순위
const row = (code, date, time, buy, viewers = 10, kind = '키뮤어') => {
  const r = Array(32).fill('');
  Object.assign(r, { 0: code, 1: `상품${code}`, 2: date, 3: time, 4: viewers, 8: kind, 10: buy, 14: 10, 15: 9000, 23: '코트' });
  return r;
};
const rows = [
  row(1, '2026-12-13', '23:37', 100), row(1, '2026-12-14', '10:07', 110), row(1, '2026-12-14', '23:37', 130), row(1, '2026-12-15', '10:07', 150),
  row(2, '2026-12-13', '23:37', 0), row(2, '2026-12-14', '10:07', 0), row(2, '2026-12-14', '23:37', 60), row(2, '2026-12-15', '10:07', 70),
  row(3, '2026-12-13', '23:37', 50), row(3, '2026-12-14', '10:07', 50), row(3, '2026-12-14', '23:37', 50), row(3, '2026-12-15', '10:07', 0),
  row(9, '2026-12-13', '23:37', 10, 5, '타사브랜드'), row(9, '2026-12-14', '10:07', 14, 5, '타사브랜드'), row(9, '2026-12-14', '23:37', 20, 5, '타사브랜드'), row(9, '2026-12-15', '10:07', 25, 5, '타사브랜드'),
];
const t = buildSalesFlow(rows, new Map([['9', { ours: ['1', '2'], why: '코트' }]]), { date: '2026-12-15', time: '10:07' });
assert.match(t, /오늘 20장 \(어제 10장 · ▲100%\)/); // 1: 150−130 vs 110−100
assert.match(t, /우리 상품 전체: 오늘 30장 \(어제 같은 시각 10장 · ▲200%\)/); // 1 + 2(70−60), 2의 어제는 누적 0 = 판매 숨김이라 합에서 빠짐
assert.match(t, /숨김·집계 불가 1개 제외/); // 3: 누적 0 = 판매 숨김
assert.match(t, /\*코트\* — 우리 묶음 합 오늘 30장 \(어제 10장\)/);
assert.match(t, /상품9>\* 오늘 5장 \(어제 4장 · ▲25%\)/);
assert.doesNotMatch(t, /기준 기록/);
// 전날 마지막 기록이 이르면 표시, 이틀 넘게 비면 집계 불가
const early = rows.filter((r) => !(r[2] === '2026-12-14' && r[3] === '23:37'));
early.push(row(1, '2026-12-14', '19:07', 125));
assert.match(buildSalesFlow(early, new Map(), { date: '2026-12-15', time: '10:07' }), /오늘 기준 기록 19:07/);
const gap = rows.filter((r) => r[2] !== '2026-12-14');
assert.match(buildSalesFlow(gap, new Map(), { date: '2026-12-15', time: '10:07' }), /오늘 판매 집계 불가/);
console.log('판매 흐름 점검 통과');
