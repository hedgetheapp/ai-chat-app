# `APP_DB` マイグレーション

## 用途
本ディレクトリは、Cloudflare D1 の業務データ正本データベース（`APP_DB`）に対する SQL マイグレーションファイルを管理する。
認証データベース（`AUTH_DB`）とは分離しており、認証用スキーマは `migrations/auth/` で別途管理する（基本設計書 `docs/architecture.md` §1.2・§3.1 参照）。

## 命名規則
ファイル名は 4 桁ゼロ埋め連番とスネークケースの変更名で構成する。

```text
NNNN_<change>.sql
```

例：
- `0001_phase1_initial.sql`
- `0002_task_organization.sql`
- `0003_document_base_revision.sql`

## 備考
- SQL ファイル本体の作成は T-04（初回 `0001`）および T-05（確定済み後続マイグレーション）の担当範囲であり、T-01 時点では本 README のみを配置する。
- 秘密値や実環境の個人情報・認証データをマイグレーションファイルに含めないこと。
