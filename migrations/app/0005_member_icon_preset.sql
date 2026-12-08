-- APP_DB 専用の Phase 1 後続マイグレーション（仕上げ §7-4）。
-- AI メンバーのプリセットアイコン識別子を保持する NULL 許容列を追加する。
-- NULL は未設定を表し、UI では頭文字アイコンを表示する。

ALTER TABLE ai_members ADD COLUMN icon_preset_id TEXT;
