-- APP_DB：U-34（引用一本化）の引用元メッセージIDを保持する NULL 許容列を追加する。
-- NULL は引用なしを表す。引用元は同一会話のメッセージ、またはスレッドの
-- 起点メッセージ（親会話側）を指すため、外部キー制約は付けない
-- （検証は Worker のメッセージ受付で行う）。

ALTER TABLE messages ADD COLUMN quote_message_id TEXT;
