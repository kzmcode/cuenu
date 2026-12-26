import type { PushOp, SyncMemoPayload } from '@cuenu/core';
import { describe, expect, test } from 'vitest';
import type { GenerateOptions } from '../src/ai/client';
import { parseDeadline } from '../src/ai/process';
import { runCron } from '../src/cron';
import { getMemo } from '../src/memos';
import { push } from '../src/sync';
import { MockAi, makeCtx, type TestCtx } from './helpers';

let n = 0;
const payload = (id: string, body: string, extra: Partial<SyncMemoPayload> = {}): SyncMemoPayload => ({
  id,
  parentId: null,
  body,
  createdAt: '2026-11-04T01:00:00.000Z', // JST 11/04 10:00
  editedAt: null,
  version: 1,
  image: null,
  ...extra,
});
const up = (m: SyncMemoPayload, base: number): PushOp => ({ opId: `dop${++n}`, memoId: m.id, kind: 'upsert', baseVersion: base, memo: m });
const pushOne = (ctx: TestCtx, op: PushOp) => push(ctx, 'dev', { deviceId: 'dev', ops: [op] });
const kindOf = (o: GenerateOptions) => Object.keys((o.schema as { properties?: object })?.properties ?? {})[0];

function deadlineAi(due: Record<string, string>, reminder: { done?: boolean } = {}): MockAi {
  const ai = new MockAi();
  ai.handler = (o) => {
    const k = kindOf(o);
    if (k === 'items') {
      const ids = [...o.user.matchAll(/<memo id="([^"]+)"/g)].map((m) => m[1]!);
      return JSON.stringify({ items: ids.map((id) => ({ id, tags: [], emoji: '📝', due: due[id] ?? '', task: due[id] ? 'レポート提出' : '' })) });
    }
    if (k === 'done') {
      return JSON.stringify({ done: !!reminder.done, body: 'レポート提出（11/10）まであと 5 日です。今日は構成だけ決めましょう。', summary: 'レポートの段取り' });
    }
    return JSON.stringify({ posts: [] });
  };
  return ai;
}
const reminderCalls = (ai: MockAi) => ai.calls.filter((c) => kindOf(c) === 'done');
const at = (iso: string) => Date.parse(iso);

describe('締め切りのリマインド', () => {
  test('期日の解釈は書いた日の前日〜2 年後だけ受け付ける', () => {
    expect(parseDeadline({ due: '2026-11-10', task: '提出' }, '2026-11-04')).toEqual({ due: '2026-11-10', task: '提出' });
    expect(parseDeadline({ due: '', task: '' }, '2026-11-04')).toBeNull();
    expect(parseDeadline({ due: '2026-11-10', task: '' }, '2026-11-04')).toBeNull();
    expect(parseDeadline({ due: '2026/11/10', task: '提出' }, '2026-11-04')).toBeNull();
    expect(parseDeadline({ due: '2026-10-01', task: '提出' }, '2026-11-04')).toBeNull();
    expect(parseDeadline({ due: '2030-01-01', task: '提出' }, '2026-11-04')).toBeNull();
  });

  test('書いた日にはリマインドせず、期日の 7 日前以降の日中に 1 回だけ投稿する', async () => {
    const ai = deadlineAi({ d1: '2026-11-20' });
    const ctx = makeCtx({ ai });
    await pushOne(ctx, up(payload('d1', '20日までにレポートを提出する'), 0));
    const r1 = await runCron(ctx); // JST 11/04 12:00。タグ付けで締め切りを抽出
    expect(r1.deadlineReason).toBe('no_deadline');
    const row = ctx.db.raw.prepare(`SELECT due_day, task FROM memo_deadlines WHERE memo_id = 'd1'`).get();
    expect(row).toEqual({ due_day: '2026-11-20', task: 'レポート提出' });

    // 8 日前はまだ
    ctx.clock.t = at('2026-11-12T03:00:00.000Z');
    expect((await runCron(ctx)).deadlineReason).toBe('no_deadline');
    // 7 日前でも夜中は出さない（JST 02:00）
    ctx.clock.t = at('2026-11-12T17:00:00.000Z');
    expect((await runCron(ctx)).deadlineReason).toBe('quiet_hours');
    // 7 日前の日中に投稿
    ctx.clock.t = at('2026-11-13T03:00:00.000Z');
    const r2 = await runCron(ctx);
    expect(r2.deadlineReason).toBe('ok');
    expect(r2.posted).toHaveLength(1);
    const post = await getMemo(ctx.db, r2.posted[0]!);
    expect(post?.ai?.sourceIds).toEqual(['d1']);
    expect(reminderCalls(ai).at(-1)!.user).toContain('締め切り: レポート提出（2026-11-20、あと 7 日）');
    const mode = ctx.db.raw.prepare(`SELECT mode FROM ai_posts`).get();
    expect(mode).toEqual({ mode: 'deadline' });

    // 同じ締め切りは 2 度リマインドしない
    ctx.clock.t = at('2026-11-14T03:00:00.000Z');
    expect((await runCron(ctx)).deadlineReason).toBe('no_deadline');
    expect(reminderCalls(ai)).toHaveLength(1);
  });

  test('期日の近いメモでも、書いた当日は出さず翌日に出す', async () => {
    const ai = deadlineAi({ d1: '2026-11-06' });
    const ctx = makeCtx({ ai });
    await pushOne(ctx, up(payload('d1', 'あさってまでに申込書を出す'), 0));
    expect((await runCron(ctx)).deadlineReason).toBe('no_deadline');
    ctx.clock.t = at('2026-11-05T00:00:00.000Z'); // JST 11/05 09:00
    expect((await runCron(ctx)).deadlineReason).toBe('ok');
  });

  test('完了の返信や、AI が完了と判断したものはリマインドしない', async () => {
    const ai = deadlineAi({ d1: '2026-11-10', d2: '2026-11-10' });
    const ctx = makeCtx({ ai });
    await pushOne(ctx, up(payload('d1', '10日までにレポート提出'), 0));
    await pushOne(ctx, up(payload('r1', '提出した。完了', { parentId: 'd1' }), 0));
    await runCron(ctx);
    ctx.clock.t = at('2026-11-05T03:00:00.000Z');
    // d1 は返信で完了 → AI を呼ばずに済み扱い。次の d2 は AI が done と判断
    ai.handler = ((base) => (o: GenerateOptions) => (kindOf(o) === 'done' ? JSON.stringify({ done: true, body: '', summary: '' }) : base(o)))(ai.handler);
    expect((await runCron(ctx)).deadlineReason).toBe('deadline_done');
    expect(reminderCalls(ai)).toHaveLength(0);
    await pushOne(ctx, up(payload('d2', '10日までに別の書類を出す'), 0));
    ctx.clock.t = at('2026-11-06T03:00:00.000Z');
    const r = await runCron(ctx);
    expect(r.deadlineReason).toBe('deadline_done');
    expect(r.posted).toHaveLength(0);
    expect(reminderCalls(ai)).toHaveLength(1);
  });

  test('期日が書き換えられたらリマインドをやり直す', async () => {
    const ai = deadlineAi({ d1: '2026-11-10' });
    const ctx = makeCtx({ ai });
    await pushOne(ctx, up(payload('d1', '10日までにレポート提出'), 0));
    await runCron(ctx);
    ctx.clock.t = at('2026-11-05T03:00:00.000Z');
    expect((await runCron(ctx)).deadlineReason).toBe('ok');
    // 期日が延びた（本文を編集）
    ai.handler = ((base) => (o: GenerateOptions) => {
      if (kindOf(o) !== 'items') return base(o);
      return JSON.stringify({ items: [{ id: 'd1', tags: [], emoji: '📝', due: '2026-11-25', task: 'レポート提出' }] });
    })(ai.handler);
    await pushOne(ctx, up(payload('d1', '25日までにレポート提出（延長）', { version: 2 }), 1));
    ctx.clock.t = at('2026-11-06T03:00:00.000Z');
    await runCron(ctx);
    const row = ctx.db.raw.prepare(`SELECT due_day, reminded_at FROM memo_deadlines WHERE memo_id = 'd1'`).get();
    expect(row).toEqual({ due_day: '2026-11-25', reminded_at: null });
  });
});
