-- APP_DB 専用。メッセージへの引用参照を格納する NULL 許容列を追加する。
-- NULL は引用なしを表し、従来行の値は変更しない。

ALTER TABLE messages ADD COLUMN quote_message_id TEXT NULL;
