-- APP_DB 専用。プロジェクトの表示用アイコンを格納する列を追加する。
-- NULL は未設定を表し、従来行の値は変更しない。

ALTER TABLE projects ADD COLUMN icon_preset_id TEXT NULL;
ALTER TABLE projects ADD COLUMN icon_image_data TEXT NULL;
