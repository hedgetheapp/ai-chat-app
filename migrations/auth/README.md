# `AUTH_DB` マイグレーション

## 用途
本ディレクトリは、Cloudflare D1 の認証専用データベース（`AUTH_DB`：Better Auth 用）に対する SQL マイグレーションファイルを管理する。
業務正本データベース（`APP_DB`）とは分離しており、Phase 4 での `taskchute-platform` 合流を見据えた構成を保つ（基本設計書 `docs/architecture.md` §1.2・§3.1・§5.12 参照）。

## 命名規則
ファイル名は 4 桁ゼロ埋め連番とスネークケースの変更名で構成する。

```text
NNNN_<change>.sql
```

例：
- `0001_better_auth_initial.sql`

## 備考
- SQL ファイル本体の作成は T-04 の担当範囲であり、T-01 時点では本 README のみを配置する。
- 本番の認証データや秘密値をマイグレーション・シード・ステージング環境へ持ち込まないこと。
