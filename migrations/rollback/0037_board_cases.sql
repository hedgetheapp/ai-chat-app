-- Run all statements as one atomic batch. Back up first. A populated case
-- table or existing operation receipts abort the batch rather than lose state.
CREATE TABLE u32_rollback_empty_guard (n INTEGER NOT NULL CHECK (n=0));
INSERT INTO u32_rollback_empty_guard SELECT count(*) FROM board_cases;
INSERT INTO u32_rollback_empty_guard SELECT count(*) FROM operations WHERE command_type IN ('board_case_create','board_case_edit','board_case_state');
DROP TABLE board_cases;
DROP TABLE u32_rollback_empty_guard;
