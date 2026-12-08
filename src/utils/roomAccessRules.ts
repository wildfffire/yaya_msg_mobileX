/**
 * 小房间（加密频道）**入房条件**解析规则 —— 与桌面端 `pocket-runtime.mjs` 的
 * `fetchRoomReadingAccess` 逐条对齐（用户 2026-12-08：小房间全部显示「未开通」）。
 *
 * 背景（真机实证）：成员的小房间是加密频道，未满足入房条件时
 * `im/api/v1/team/message/list/homeowner` 一律拒绝，`getRoomMessages` 于是回退到
 * 大房间频道 —— 页面把它当成「本侧不可用」（历史修复，见 roomSideUnavailable）。
 * 但服务端其实在 `im/team/room/info` 里明确告诉了要什么：
 *
 *   · status 200  + channelInfo.channelId === 请求的 channelId → 有权限（allowed）
 *   · status 2001 → 需要回答「入房问题」（content.channelAccess.question/questionId，
 *                   或 message 里塞的一段 JSON），答案走
 *                   `team/channel/question/answer/verify` 校验，通过后即可读
 *   · status 2002 / 带 access.tip → 条件未满足（restricted），
 *                   文案由服务端给（pocketAccessMode=2 或提到「鸡腿」= 需要消费）
 *
 * 用户口语里的「小房间密码」就是这里的入房问题答案。
 */

import { parseJsonExact } from './json';

export type RoomAccessKind = 'allowed' | 'question' | 'restricted' | 'unknown';

export interface RoomAccessResult {
  kind: RoomAccessKind;
  /** 入房问题（kind='question'） */
  question: string;
  /** 问题 id（answer/verify 的必填入参；长整数按字符串保精度） */
  questionId: string;
  /** 服务端给出的进入条件提示（kind='restricted' 时展示） */
  tip: string;
  /** 受限原因：'gift' = 需要鸡腿/礼物才能进 */
  reason: '' | 'gift';
  /** 是否允许发言（false = 只能看） */
  sendText: boolean | null;
  /** 兜底提示（kind='unknown' 时给用户看） */
  message: string;
}

const EMPTY: RoomAccessResult = {
  kind: 'unknown',
  question: '',
  questionId: '',
  tip: '',
  reason: '',
  sendText: null,
  message: '',
};

/** 值可能是对象，也可能是服务端塞在 message 里的 JSON 串（2001 常见） */
function toObject(value: unknown): any {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || (text[0] !== '{' && text[0] !== '[')) return null;
  // parseJsonExact：questionId 可能是 18~19 位整数，普通 JSON.parse 会丢精度
  const parsed = parseJsonExact(text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function pickMessage(data: any): string {
  const raw = data?.message ?? data?.msg ?? data?.statusDesc ?? data?.error;
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  // message 里是一段 JSON（含 question/questionId）时不把它当人话展示
  return text && text[0] !== '{' && text[0] !== '[' ? text : '';
}

function normId(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * 解析 `im/team/room/info` 的响应体。
 *
 * @param res      接口原始响应（会被 `assertPocketOk` 拦下的 2001/2002 也在这里，
 *                 所以调用方必须走**不抛错**的请求通道）
 * @param channelId 本次核对的小房间 channelId（= 成员库的 yklzId）
 */
export function parseRoomAccess(res: any, channelId: unknown): RoomAccessResult {
  const data = res && typeof res === 'object' ? res : {};
  const content = data.content && typeof data.content === 'object' ? data.content : {};
  const status = Number(data.status ?? data.code);
  const id = normId(channelId);
  const channelInfo = content.channelInfo || content.channel || {};
  const returnedId = normId(channelInfo.channelId ?? channelInfo.id);
  const sendText = typeof content?.userFunction?.sendText === 'boolean'
    ? (content.userFunction.sendText as boolean)
    : null;

  let access: any = content.channelAccess
    // 2001 时 access 常被塞进 message（桌面端同样在 2001 分支再取一次）
    ?? (status === 2001 ? toObject(data.message) : null);
  if (status === 2001 && content.channelAccess) access = content.channelAccess;

  // ── 1) 条件未满足（restricted）：2002 或服务端给了 tip ──────────────
  const tip = typeof access?.tip === 'string' ? access.tip.trim() : '';
  if (status === 2002 || tip) {
    const msg = tip || pickMessage(data) || '需要满足小房间的进入条件';
    const mode = channelInfo.pocketAccessMode ?? access?.pocketAccessMode;
    const reason: '' | 'gift' = Number(mode) === 2 || msg.includes('鸡腿') ? 'gift' : '';
    return { ...EMPTY, kind: 'restricted', tip: msg, reason, sendText, message: msg };
  }

  // ── 2) 需要回答入房问题（question）─────────────────────────────────
  if (access || status === 2001) {
    const question = typeof access?.question === 'string' ? access.question.trim() : '';
    const questionId = normId(access?.questionId);
    if (question && questionId) {
      return { ...EMPTY, kind: 'question', question, questionId, sendText };
    }
    return { ...EMPTY, kind: 'unknown', sendText, message: '未能取得完整的入房问题，请重试' };
  }

  // ── 3) 正常返回：只有频道 id 对得上才算 allowed ─────────────────────
  if (status === 200 && data.success !== false && content.success !== false) {
    if (!id || returnedId === id) {
      return { ...EMPTY, kind: 'allowed', sendText };
    }
    return { ...EMPTY, kind: 'unknown', sendText, message: '口袋返回的频道信息与当前房间不一致，请重试' };
  }

  // ── 4) 其它错误 ────────────────────────────────────────────────────
  const msg = pickMessage(data);
  return {
    ...EMPTY,
    kind: 'unknown',
    sendText,
    message: msg && !/^ok$/i.test(msg) ? msg : '无法核对小房间权限，请重试',
  };
}

/** 受限/无权限时给用户看的一句话（UI 只关心这个） */
export function roomAccessHint(result: RoomAccessResult | null | undefined): string {
  if (!result) return '';
  if (result.kind === 'restricted') return result.tip || result.message;
  if (result.kind === 'unknown') return result.message;
  return '';
}
