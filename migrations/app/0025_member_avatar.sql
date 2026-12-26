-- APP_DB 専用。AI メンバーの表示用画像データの NULL 許容列を追加する。
-- NULL は未設定。既存のプリセット識別子と他の列を変更しない。

ALTER TABLE ai_members ADD COLUMN avatar_image_data TEXT NULL;
