-- APP_DB 専用の F-14 後続マイグレーション。
-- AI メンバーの表示用テーマカラーキーを保持する NULL 許容列を追加する。
-- NULL は未設定を表し、UI ではメンバー ID からテーマカラーを自動割当する。
-- キーの許容値は Worker のメンバー作成・編集で検証する。

ALTER TABLE ai_members ADD COLUMN theme_color TEXT;
