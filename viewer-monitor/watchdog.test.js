// [수정64] 크롬 수집 끊김 알림 점검: node watchdog.test.js (시트·슬랙 대신 가짜 객체)
process.env.BRAND_LABEL = '키뮤어';
process.env.SLACK_WEBHOOK_WATCHDOG = 'https://example.invalid/hook';
process.env.VIEWER_SPREADSHEET_ID = 'test';
const assert = require('node:assert');
const { collectWatchdog } = require('./collect_viewers.js');
let cell = 'ok';
const sent = [];
const sheets = {
  spreadsheets: {
    get: async () => ({ data: { sheets: [{ properties: { title: '수집_알림상태', sheetId: 1 } }] } }),
    values: {
      get: async () => ({ data: { values: [[cell]] } }),
      update: async ({ requestBody }) => { cell = requestBody.values[0][0]; },
    },
  },
};
global.fetch = async (_url, { body }) => { sent.push(JSON.parse(body).text); return { ok: true }; };
const cache = (minAgo) => new Map([['1', { t: new Date(Date.now() - minAgo * 60000).toISOString() }]]);
(async () => {
  await collectWatchdog(sheets, cache(30));            // 정상 → 아무것도 안 보냄
  assert.strictEqual(sent.length, 0);
  await collectWatchdog(sheets, cache(150));           // 2시간 넘음 → 끊김 1번
  assert.match(sent[0], /크롬 수집 끊김/);
  assert.ok(cell.startsWith('down:'));
  await collectWatchdog(sheets, cache(180));           // 계속 끊김 → 다시 안 보냄
  assert.strictEqual(sent.length, 1);
  await collectWatchdog(sheets, cache(5));             // 다시 들어옴 → 복구 1번
  assert.match(sent[1], /다시 들어옴 .* 끊긴 시간/);
  assert.strictEqual(cell, 'ok');
  console.log('수집 끊김 알림 점검 통과');
})();
