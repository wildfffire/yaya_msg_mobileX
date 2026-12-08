// 小房间（加密频道）入房条件解析回归锁（纯 Node，零新增依赖）。
//
// 用户 2026-12-08：「小房间都显示关闭了，似乎获取不到小房间的密码」。
// 真机实证：成员的小房间是加密频道，未满足入房条件时消息接口一律拒绝 →
// getRoomMessages 回退大房间 → 页面显示「该成员的小房间未开通」（以前是对的，
// 现在会先核对 room/info 把真实条件交给用户）。
//
// 锁住三件事：
//   1. 2001 = 需要回答入房问题（question + questionId），questionId 必须保精度；
//   2. 2002 / 带 tip = 受限（文案由服务端给，提到鸡腿要标记 gift）；
//   3. 200 但频道对不上 / 结构变化 → unknown，绝不猜成 allowed（猜错会当有权限去读）。
import { execSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const tmp = mkdtempSync(join(tmpdir(), 'yaya-room-access-'));

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (error) {
    results.push({ ok: false, name, error });
  }
}

try {
  execSync(
    `npx tsc "${join(root, 'src', 'utils', 'roomAccessRules.ts')}" --rootDir "${root}" --outDir "${tmp}" --module commonjs --target es2019 --moduleResolution node --skipLibCheck`,
    { cwd: root, stdio: 'inherit' },
  );
  const mod = await import(`file://${join(tmp, 'src', 'utils', 'roomAccessRules.js')}`);
  const { parseRoomAccess, roomAccessHint } = mod;
  assert.equal(typeof parseRoomAccess, 'function', '编译产物里没有 parseRoomAccess');

  const SMALL = '34526154'; // 覃柯蒙的 yklzId（真机日志里被回退的那个）

  await check('★ 200 + 频道一致 → allowed（真的有权限，保持「未开通」原提示）', () => {
    const r = parseRoomAccess({
      status: 200,
      success: true,
      content: { channelInfo: { channelId: 34526154 }, userFunction: { sendText: true } },
    }, SMALL);
    assert.equal(r.kind, 'allowed');
    assert.equal(r.sendText, true);
    assert.equal(roomAccessHint(r), '');
  });

  await check('★ 2001 + channelAccess → question（这就是用户说的「密码」）', () => {
    const r = parseRoomAccess({
      status: 2001,
      message: '需要回答问题',
      content: { channelAccess: { question: '我最喜欢的颜色？', questionId: '762900000000000001' } },
    }, SMALL);
    assert.equal(r.kind, 'question');
    assert.equal(r.question, '我最喜欢的颜色？');
    assert.equal(r.questionId, '762900000000000001');
  });

  await check('★ 2001 且 question 塞在 message JSON 里 → question，且 questionId 不丢精度', () => {
    const r = parseRoomAccess({
      status: 2001,
      message: '{"question":"暗号是什么","questionId":1234567890123456789,"tip":""}',
    }, SMALL);
    assert.equal(r.kind, 'question');
    assert.equal(r.question, '暗号是什么');
    assert.equal(r.questionId, '1234567890123456789', '19 位 questionId 必须按字符串保留');
  });

  await check('★ 2002 → restricted，文案用服务端的 tip', () => {
    const r = parseRoomAccess({
      status: 2002,
      message: 'ok',
      content: { channelAccess: { tip: '送出 100 个鸡腿即可进入', pocketAccessMode: 2 } },
    }, SMALL);
    assert.equal(r.kind, 'restricted');
    assert.equal(r.tip, '送出 100 个鸡腿即可进入');
    assert.equal(r.reason, 'gift');
    assert.equal(roomAccessHint(r), '送出 100 个鸡腿即可进入');
  });

  await check('tip 不提鸡腿但 pocketAccessMode=2 → 仍标记 gift', () => {
    const r = parseRoomAccess({
      status: 2002,
      content: { channelInfo: { pocketAccessMode: 2 }, channelAccess: { tip: '条件未满足' } },
    }, SMALL);
    assert.equal(r.reason, 'gift');
  });

  await check('200 + 返回的频道 id 不一致 → unknown（绝不猜成有权限）', () => {
    const r = parseRoomAccess({
      status: 200,
      content: { channelInfo: { channelId: 34279822 } }, // 大房间 id
    }, SMALL);
    assert.equal(r.kind, 'unknown');
    assert.ok(roomAccessHint(r).includes('不一致'));
  });

  await check('2001 但问题/问题 id 不全 → unknown 且提示重试', () => {
    const r = parseRoomAccess({
      status: 2001,
      content: { channelAccess: { questionId: '1' } },
    }, SMALL);
    assert.equal(r.kind, 'unknown');
    assert.ok(roomAccessHint(r).includes('入房问题'));
  });

  await check('其它错误：透传服务端文案，不把 "ok" 当提示', () => {
    assert.equal(parseRoomAccess({ status: 500, message: '服务开小差了' }, SMALL).message, '服务开小差了');
    assert.equal(parseRoomAccess({ status: 500, message: 'ok' }, SMALL).kind, 'unknown');
    assert.ok(roomAccessHint(parseRoomAccess({ status: 500, message: 'ok' }, SMALL)).includes('重试'));
  });

  await check('空响应/字符串状态码不崩', () => {
    assert.equal(parseRoomAccess(null, SMALL).kind, 'unknown');
    assert.equal(parseRoomAccess({ status: '2001', content: null }, SMALL).kind, 'unknown');
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`  ✓ ${r.name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${r.name}\n    ${r.error?.message || r.error}`);
  }
}
console.log(`\n[room-access-rules] ${results.length - failed}/${results.length} 通过`);
if (failed) process.exitCode = 1;
