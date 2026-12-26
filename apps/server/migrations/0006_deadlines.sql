-- メモから読み取った締め切り（タグ付けジョブで抽出）。締め切りが近づいたらリマインドを 1 回だけ投稿する
CREATE TABLE memo_deadlines (
  memo_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,             -- 抽出時のメモの本文版
  due_day TEXT NOT NULL,                -- ユーザー TZ の日付 YYYY-MM-DD
  task TEXT NOT NULL,                   -- 何の締め切りか（短い名詞句）
  reminded_at TEXT,                     -- リマインドを投稿（または不要と判断）した日時
  updated_at TEXT NOT NULL
);
CREATE INDEX memo_deadlines_due ON memo_deadlines(due_day);

-- AI 投稿の生成モード。insight=メモの組み合わせ・再発見、deadline=締め切り前のリマインド
ALTER TABLE ai_posts ADD COLUMN mode TEXT NOT NULL DEFAULT 'insight';
