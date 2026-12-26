// 締め切りのリマインド。
// - 締め切りはタグ付けジョブがメモから抽出して memo_deadlines に保存する（process.ts）
// - 書いた日にはリマインドしない。期日の LEAD_DAYS 日前から、現地時間の日中に 1 件ずつ、締め切りごとに 1 回だけ投稿する
// - 「期限が近いです」だけの通知ではなく、残り日数で終わる具体的な段取りを AI に書かせる
// - スレッドの返信や関連メモから完了・中止が読み取れたらリマインドしない
import type { UserSettings } from '@cuenu/core';
import type { Ctx } from '../context';
import { getState, setStateStmt, stmt } from '../db';
import { nearest } from '../embeddings';
import type { MemoRow } from '../memos';
import { addDays, localDay, localDayStartUtc } from '../util';
import { AiError, generateJson, type AiClient } from './client';
import { ruleLabel } from './feedback';
import { postsToday, savePost, type GenerateResult } from './posts';
import { DATA_RULE, memoTag } from './prompt';

/** 期日の何日前からリマインドするか */
export const LEAD_DAYS = 7;
/** リマインドを投稿する現地時刻の範囲 [開始, 終了) */
const DAY_HOURS: [number, number] = [7, 22];
const FAILS_KEY = 'deadline.failures';
const MAX_FAILURES = 3;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    done: { type: 'BOOLEAN' },
    body: { type: 'STRING' },
    summary: { type: 'STRING' },
  },
  required: ['done', 'body', 'summary'],
};

interface DeadlineRow extends MemoRow {
  due_day: string;
  task: string;
}

function localHour(now: Date, tz: string): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now);
  return Number(h);
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400_000);

export async function generateDeadlineReminder(ctx: Ctx, ai: AiClient, settings: UserSettings): Promise<GenerateResult> {
  const db = ctx.db;
  const now = ctx.now();
  const nowIso = now.toISOString();
  const tz = settings.timezone;
  if (settings.dailyAiPostLimit - (await postsToday(ctx, settings)) <= 0) return { posted: [], reason: 'daily_limit' };
  const hour = localHour(now, tz);
  if (hour < DAY_HOURS[0] || hour >= DAY_HOURS[1]) return { posted: [], reason: 'quiet_hours' };

  const today = localDay(now, tz);
  // 期日が今日〜LEAD_DAYS 日後、まだリマインドしていない、今日より前に書いたメモ
  const d = await db.first<DeadlineRow>(
    `SELECT m.*, d.due_day, d.task FROM memo_deadlines d JOIN memos m ON m.id = d.memo_id
     WHERE d.reminded_at IS NULL AND m.deleted_at IS NULL AND d.version = m.version
       AND d.due_day >= ? AND d.due_day <= ? AND m.created_at < ?
     ORDER BY d.due_day ASC, m.created_at ASC LIMIT 1`,
    today,
    addDays(today, LEAD_DAYS),
    localDayStartUtc(today, tz),
  );
  if (!d) return { posted: [], reason: 'no_deadline' };
  const markDone = () =>
    db.batch([stmt(`UPDATE memo_deadlines SET reminded_at = ? WHERE memo_id = ?`, nowIso, d.id), setStateStmt(FAILS_KEY, '0')]);

  const replies = await db.all<MemoRow>(
    `SELECT * FROM memos WHERE parent_id = ? AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 20`,
    d.id,
  );
  const lastUserReply = replies.filter((r) => r.author === 'user').at(-1);
  const label = lastUserReply ? ruleLabel(lastUserReply.body) : null;
  if (label === 'done' || label === 'declined') {
    await markDone();
    return { posted: [], reason: 'deadline_done' };
  }

  // 関連メモ（進み具合や使える材料）
  const related: MemoRow[] = [];
  const emb = await db.first<{ vector: string; scale: number }>(
    `SELECT vector, scale FROM embeddings WHERE model = ? AND dim = ? AND memo_id = ?`,
    ai.embedModel,
    ai.embedDim,
    d.id,
  );
  if (emb) {
    const ids = (await nearest(db, ctx.env, ai, emb, { limit: 6, excludeIds: new Set([d.id, ...replies.map((r) => r.id)]) }))
      .filter((h) => h.score >= 0.55)
      .map((h) => h.memoId);
    if (ids.length) {
      related.push(
        ...(await db.all<MemoRow>(
          `SELECT * FROM memos WHERE deleted_at IS NULL AND author = 'user' AND id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at ASC`,
          ...ids,
        )),
      );
    }
  }

  const left = daysBetween(today, d.due_day);
  const system = [
    'あなたは個人用メモアプリ「Cuenu」のアシスタントです。締め切りが近づいた用事について、今から取りかかれる作業を提案する投稿を書きます。',
    DATA_RULE,
    '出力は指定の JSON のみ。あなたは提案文を作るだけで、メール送信・予定登録・外部サービスの操作は行いません。',
    '「期限が近いです」「確認してみてはいかがでしょうか」だけの通知や、メモの言い換えにしないこと。残り日数で終わる段取り（今日やる最初の一手、分けた作業と目安の日、準備するもの・確認先）を具体的に示すこと。',
    '関連メモに使える材料・過去の似た経験・途中まで進んだ形跡があれば結びつけること。メモから分からない細部は推測と分かるように書くこと。',
    'スレッドの返信や関連メモから、すでに完了・提出・中止したと読み取れる場合は done=true にする（body と summary は空でよい）。',
    'body は日本語 250 字程度まで、Markdown 可。冒頭で何の締め切りがいつか（あと何日か）を一言で書く。summary は一行要約。',
  ].join('\n');
  const user = [
    `現在: ${nowIso}（タイムゾーン ${tz}、ユーザー現地日付 ${today}）`,
    `締め切り: ${d.task}（${d.due_day}、あと ${left} 日）`,
    '',
    '## 締め切りが書かれたメモと返信',
    memoTag({ id: d.id, created: d.created_at, kind: 'deadline' }, d.body),
    ...replies.map((r) => memoTag({ id: r.id, created: r.created_at, kind: 'reply', author: r.author }, r.body, 300)),
    '',
    '## 関連するメモ',
    ...related.map((r) => memoTag({ id: r.id, created: r.created_at, kind: 'related' }, r.body, 400)),
  ].join('\n');

  let out: { done?: unknown; body?: unknown; summary?: unknown };
  try {
    out = await generateJson(ai, { system, user, schema: SCHEMA, temperature: 0.4, maxOutputTokens: 1024 });
    if (out.done !== true && (typeof out.body !== 'string' || out.body.trim().length < 10 || out.body.length > 1500)) {
      throw new AiError('bad_response', 'invalid reminder body');
    }
  } catch (e) {
    // 同じ締め切りで失敗を繰り返したら諦める（無限再試行しない）
    const fails = Number((await getState(db, FAILS_KEY)) ?? '0') + 1;
    if (fails >= MAX_FAILURES && !(e instanceof AiError && e.kind === 'rate_limited')) await markDone();
    else await db.batch([setStateStmt(FAILS_KEY, String(fails))]);
    throw e;
  }
  if (out.done === true) {
    await markDone();
    return { posted: [], reason: 'deadline_done' };
  }

  const body = (out.body as string).trim();
  const summary = (typeof out.summary === 'string' && out.summary.trim()) || body.slice(0, 120);
  const jobId = `deadline:${d.id}:${d.due_day}`;
  const versions = new Map([[d.id, d.version]]);
  const id = await savePost(ctx, ai, settings, jobId, { kind: 'action', body, sourceIds: [d.id], confidence: 1, summary }, versions, 'deadline');
  // 上限で保存できなかったときは次回に回す。同じ jobId がすでにあれば（再試行）済みとして扱う
  const exists = id ? true : !!(await db.first(`SELECT 1 AS x FROM ai_posts WHERE job_id = ?`, jobId));
  if (exists) await markDone();
  return { posted: id ? [id] : [], reason: id ? 'ok' : exists ? 'duplicate' : 'daily_limit' };
}
