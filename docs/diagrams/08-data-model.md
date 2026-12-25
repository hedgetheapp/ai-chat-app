# 08 データモデル図（現行 ER、主要関係）

- 正本：この文書（mermaid＋表）。PNG は生成物であり正本ではない
- 時点：2026-12-26 時点。`dev-repo/migrations/` の全ファイル（app 0001〜0022、auth 0001〜0003）を適用した最終形で確定した（実 D1 の適用状況そのものは未確認＝注記参照）
- 根拠：migration 全件の実物と、認可まわりの Worker コード。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-recovery-data.md`（図08の節）
- 範囲：全テーブル網羅ではなく、接続・付与・メンバー・ジョブ・プロジェクト・会話の主要関係に絞る（APP_DB 33テーブル／AUTH_DB 6テーブルのうち中心部分）
- 辺の区別：実線＝外部キー（FK）あり、点線＝FK のない値対応。混ぜると誤りになる

## ER 図（APP_DB の中心）

```mermaid
erDiagram
    app_users ||--o{ operations : "冪等受付"
    ai_providers ||--o{ ai_provider_models : "モデル一覧"
    ai_providers ||--o{ ai_members : "接続先（必須）"
    ai_providers ||--o{ ai_jobs : "provider_id"
    ai_providers ||--o{ ai_execution_sessions : "provider_id"
    ai_members ||--o{ project_members : "所属"
    projects ||--o{ project_members : "所属"
    projects ||--o{ conversations : "project_id（main は NULL）"
    conversations ||--o{ conversations : "スレッド親"
    conversations ||--o{ messages : "server_seq で一意"
    ai_members ||--o{ messages : "送信者"
    messages ||--o{ ai_jobs : "1投稿から対象ごとに1ジョブ"
    ai_members ||--o{ ai_jobs : "対象メンバー"
    ai_execution_sessions ||--o{ ai_jobs : "補助状態（正本は messages）"
    ai_jobs ||--o{ ai_jobs : "バトン元"
    ai_jobs }o--|| messages : "結果発言"
    ai_members ||--o{ mcp_connections : "1接続1メンバー"
    mcp_connections ||--o{ mcp_connection_project_grants : "付与"
    projects ||--o{ mcp_connection_project_grants : "付与"
    ai_jobs ||--o{ mcp_claim_requests : "claim 指紋履歴"
    mcp_claim_requests }o..|| mcp_connections : "connection_id（FK なし・値対応）"
    messages }o..|| ai_jobs : "job_id（FK なし・値対応）"
    ai_execution_sessions }o..|| ai_jobs : "in_flight／last_committed（FK なし）"
    conversations }o..|| messages : "root_message_id（FK なし）"
```

- `mcp_result_assertions` は CHECK (1=0) のため行が原理的に入らない検証専用表（行数0であること自体が検証条件）。辺は引かない
- `runner_heartbeats` は他テーブルへの FK が無い独立表（図07の復旧判定との接点）
- 跨 DB の対応：APP_DB の `app_users.auth_subject_id` ＝ AUTH_DB の `user.id`（FK は張れないため値対応のみ）

## AUTH_DB（6テーブル）

```mermaid
erDiagram
    user ||--o{ session : "CASCADE"
    user ||--o{ account : "CASCADE"
    user ||--o{ google_verified_grant : "authUserId"
    google_verified_grant ||--|| google_prebinding : "grantId（一意）"
    google_prebinding }o--|| account : "複合 FK"
```

- `verification` は Better Auth 標準表で他と辺を持たない。`session` には Google 連携の列（googleGrantId／googleVersion、migration 0003）とトリガ3件がある
- prod の grant／prebinding 登録は0件のまま（本人の手続き待ち）。staging は登録済み。詳細は `04-auth-connections.md`

## 周辺（図では箱だけ。主要関係の外）

- タスク系：`tasks`（owner／project／linked_conversation／linked_job へ FK）、`task_list_versions`・`task_organization_applied_items`（FK なし・値対応）、`documents`（project／author へ FK、base_document_id は自己 FK）、`task_document_links`
- 考え中表示：`message_public_steps`（message へ FK・CASCADE）、`job_live_progress`（job_id は FK なし）
- 教訓群：`memories_and_rules` を中心に `lesson_sources`／`lesson_claim_selections`／`lesson_references`／`lesson_outcomes`／`lesson_check_pending`／`lesson_approval_receipts`／`lesson_revision_receipts`
- その他：`exp_events`・`audit_logs`（いずれも FK なし。参照列は値対応のみで、整合を保証する仕組みは migration に無い）

## 認可の積（付与∩所属∩有効）

この図の中心にある関係。定義はコードに明文化されている（`apps/worker/src/mcp/scope.ts`）：接続レコードの付与だけを信じず、読み取り・書き込みのたびに D1 で引き直す。

**プロジェクト範囲** ＝ 次の3つの積：
1. 付与：`mcp_connection_project_grants` で対象接続、`is_active=1` かつ `revoked_at IS NULL`
2. 所属：`project_members` で接続の束縛メンバー、`is_active=1`
3. 有効：`projects.status='active'`

**接続自体の有効（前提段）**：Bearer のハッシュが現行／次期のどちらかに一致（秘密そのものは D1 に無い）、`status='active'`、未失効（NULL は無期限として可。ただし下記の actor を除く）、束縛メンバーが未アーカイブ、qualification が viewer か actor。

- **actor（書き込み資格）は expires_at が NULL だと使えない**。この必須化は DB の CHECK ではなくアプリ層の判定（0017 の列コメントは「actor は必須」と書くが DB は通す）。図でも DB 制約のように描かない
- 会話の範囲は上記に加えて `conversations.is_archived=0`、スレッドは親会話との project_id の矛盾がないこと、main 会話は接続の `include_main=1` の時だけ
- 読み口は二重化されている：認証時に確定した付与集合と、データ読み取り時点のライブな付与・所属・プロジェクト状態の両方を照合する

## DB の分離と環境

- APP_DB（業務正本）と AUTH_DB（Better Auth 用）は別の D1。staging／prod とも同じスキーマ構成で、環境ごとに別実体（計4実体）。バインディングと migrations_dir は `apps/worker/wrangler.jsonc` の env ごとに定義
- migration の番号の注意：app には **0009・0010 のファイルが存在しない**。0011〜0013 はファイル名と内部コメントの番号が3つずれている（経緯は未確認）。図の脚注としてはファイル名基準で書く

## 注記（推測・未確認・食い違い）

- ［未確認］staging／prod の実 D1 に全 migration（app 0022／auth 0003 まで）が適用済みかは、実 D1 を引いていないため未確認。本図は「migration 定義上の現行形」
- architecture.md §3.2 の ER は現行と大きくずれている：接続・付与系（mcp_*）、runner_heartbeats、考え中表示、教訓群、Google 連携が無く、逆に §3.2／§3.4 が描く `approval_requests` は全 migration のどこにも存在しない（未実装）。§3.4 の media_assets／r2_usage_counters／routines／fcm_devices も未実装。本図は migration の最終形を正とする
- FK の有無は同種の参照でも揃っていない（例：付与表の connection_id には FK があるが、mcp_claim_requests の connection_id には無い）。本図の点線一覧がその実物
- ai_jobs の status 等の列挙値は DB の CHECK ではなくアプリ層（enums.ts 等）で管理される。状態の値域と遷移は `06-job-states.md` が正本
