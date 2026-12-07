# ai-chat-app

AI チャットアプリの開発用リポジトリ。GitHub の `main` が正本（push 済み＝決定、未 push＝下書き）。

## 状態

- 基本設計 v0.3：2026-12-07 に判断事項13件すべて決定済み
- 要件定義の正本：v0.6（プロジェクトファイル側 `~/workspace/ai-chat-app/requirements-definition-draft-v06-2026-12-07.md`）
- 基本設計書の清書（`docs/architecture.md`）は清書工程でここへ追加する

## 運用ルール

- 編集前に `git pull --ff-only`、終わったら commit + push
- `--force` は使わない
- push の完了は remote の HEAD を読み戻して確認する
