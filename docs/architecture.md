# AI チャットアプリ 基本設計書

- **ステータス**：基本設計 確定（2026-12-07）
- **位置づけ**：本書は基本設計の正本である。
- **清書元**：基本設計ドラフト v0.3（2026-12-07。Gemini 起草、ChatGPT 補強・再確認、Muse 実環境照合を経て、判断事項 #1〜#13 を本人が決定）
- **要件の正本**：要件定義書 v0.6（2026-12-07 本人承認済み）
- **準拠文書**：基本設計引き継ぎパッケージ（2026-12-05、2026-12-07 更新）、見張り標準形（`watchdog-standard-2026-12-06.md`、採用済み）、役割文書 v2.4

---


## 0. 固定前提（本書で再検討しない条件）

本設計は、以下の承認済みの固定前提に従う。

1. **費用**：無料枠のみを利用する。有料プラン・有料サービス（独自ドメイン新規購入、有料 VPS、R2 超過課金など）は、本人の承認なしに採用しない。
2. **インフラ土台**：Cloudflare Workers（＋Static Assets）、D1、Durable Objects（SQLite-backed、WebSocket Hibernation API 前提）を使用する。R2 は Phase 2 以降に別途承認を得て有効化する。実行役は当面 Muse VM を借用し、環境変数とファイル境界で分離して、実行役全体を外部環境へ移設できるようにする。
3. **AI 接続（4経路）**：実測済みの Gemini（`agy`）、ChatGPT（`chatgpt_plan` ラッパー改修版）、Muse（`musegadget`）、Codex（`codex exec`）を使用する。能力表の正本は引き継ぎパッケージ §2 とする。**メンバー設定（モデル・推論レベル・カスタムプロンプト・使用量）は、各接続が対応する範囲でのみ有効とする。**
4. **Phase 1 受入対象**：PC の Web UI（PC ブラウザおよび PC へ入れて使える形態）を受入対象とする。Android 実機検証（V-3）は Phase 2 の直前に必ず実施し、Phase 2 へ進むための条件とする。
5. **通信・実行の意味論**：V-2 で実測済みの方式を採用する。送信側 Outbox を使用し、永続化後に ACK を返し、再接続時に再送する。`message_id` による冪等化、原子的な claim、`lease_token`/`attempt_generation` による世代管理、`at-least-once` 実行および結果保存の冪等性を確保する。外部変更の結果が不明な場合は `manual_review` で停止する。会話履歴の正本は D1 の確定済みメッセージとし、AI 側の継続 ID は再利用可能な補助状態として扱う。
6. **実行役の監督**：見張り標準形（5秒ポーリング、非ブロッキング `flock`、ブートID・PID・開始時刻による同一性照合、サーキットブレーカー、重要通知の保持再送）に従う。
7. **TaskChute 合流方針**：Phase 1〜3 は独立した軽量なアプリとして構築し、Phase 4 で `hedgetheapp/taskchute-platform` と合流する。データ基盤と認証分離パターンは、合流の障壁とならないよう親和性を保つ。

---

## 1. 技術スタック

### 1.1 採用スタック一覧（無料枠・`taskchute-platform` 親和性重視）

| 層 | 項目 | 採用技術・構成 | 選定理由・固定前提との整合 |
|---|---|---|---|
| **全体** | 言語・モノレポ | **TypeScript 5.x** / **pnpm workspaces** | フロントエンド・Workers・実行役で型定義（API スキーマ、能力表、状態 enum）を `packages/shared` として共有し、不整合を防ぐ。 |
| **全体** | スキーマ検証・ID | **Zod**（または Valibot）/ **UUIDv7**（`uuidv7` 等） | D1 側で `CHECK` 制約を乱用せず、アプリ層で厳格に検証する方針（引き継ぎ §5-3）に従う。UUIDv7 はクライアント側 Outbox の採番に適し、`taskchute-platform` と同型である。ただし、会話の厳密な順序には D1 で採番する `turn_seq` / `server_seq` を使う。 |
| **フロントエンド** | フレームワーク・ビルド | **React 19** + **Vite 6+** + **TypeScript** | `taskchute-platform`（React 19 / Vite）と完全に一致する。初期実装から画面・機能単位でモジュールを分割し、単一ファイルが 8,000 行を超える肥大化を避ける。 |
| **フロントエンド** | ルーティング・データ取得 | **TanStack Router**（または React Router v7）+ **TanStack Query** | 画面状態・キャッシュ・リロード復帰・再取得の制御を明確にし、ローカル Outbox（IndexedDB）との楽観的更新と収束を実装しやすくする。 |
| **フロントエンド** | ローカル送信箱（Outbox） | **IndexedDB**（薄いラッパー `idb`）。Phase 1 では Service Worker を使用せず、IndexedDB Outbox のみを使用する。Phase 2 で Service Worker を導入する。 | Phase 1 の構成は V-2 のブラウザ実測で検証済みである。Chromium + IndexedDB で、ブラウザの完全再起動をまたいだ保持と再送を確認した。 |
| **フロントエンド** | スタイリング | **Tailwind CSS v4** + **自前 CSS トークン（CSS Variables）** | `data-theme="home\|company"` による CSS トークンの差し替えで、「自宅モード（RPG風）」と「会社モード（ビジネスUI）」を軽量に即時切替できる。 |
| **フロントエンド** | ヘッドレス UI 基盤 | **Radix UI**（単一基盤）+ **shadcn/ui** レシピ（必要部品のみ手動導入） | 引き継ぎ §1.3 の「ヘッドレス基盤は1つだけ」に従う。実績が豊富で、Kibo UI や汎用部品との親和性が最も高く、AI UI の参照例も多い。 |
| **フロントエンド** | AI 固有 UI の参照・単機能 UI | **AffectUI** は低優先とし、トークンの置換を前提に骨格と状態遷移のみを参考にする。**Kibo UI** は依存関係を確認し、必要部品のみを移植または再構築する。単機能 UI は **Sonner**、**cmdk**（IME の誤確定を防げることの確認が条件）、**react-resizable-panels**、**@tanstack/react-virtual** とする。 | 引き継ぎ §1.1〜§1.3 のルールに準拠する。`uiarc` はデザインの参考に限る。Magic UI / React Bits / GSAP / Animate UI は導入しない。モーションは素の CSS と自前トークンから始める。部品の採用時は最新状態とライセンスを確認し、コミットを固定する。 |
| **フロントエンド** | Markdown 表示・編集 | Phase 1：**react-markdown** + **remark-gfm** + plain textarea（分割/切替プレビュー）<br>Phase 2：`taskchute-platform` の `NoteMarkdownEditor` の知見を活かしたインラインライブプレビュー＋`[[内部リンク]]` | Phase 1 は作成者の明示とタスクの双方向リンクを確実に機能させる最小構成とし、Phase 2 で Obsidian 風の編集へ拡張する。 |
| **フロントエンド** | PC アプリ化 | Phase 1：**Web UI + PWA（Web App Manifest）**（デスクトップ導入可能）<br>必要時に **Tauri v2** ラッパーを追加する。 | PWA は無料でビルド負荷が最小であり、PC にアプリとして導入できる。端末操作ノードとの連携が具体化した段階で、必要に応じて Tauri v2 を追加する。 |
| **入り口側（Edge）** | ランタイム・ルーティング | **Cloudflare Workers**（Static Assets 配信込み）+ **Hono** | Workers の無料枠（100,000 req/day、CPU 10ms/req、静的アセット無料）で軽量に動作する。ミドルウェア・Zod バリデーション・OpenAPI/型推論が明快である。 |
| **入り口側（DB/DO/Storage）** | 永続化・プッシュ | **Cloudflare D1**（`APP_DB` / `AUTH_DB` を分離）+ **SQLite-backed Durable Objects**（WebSocket Hibernation API）+ **R2**（Phase 2 以降）。UI のリアルタイム更新は Phase 1 では適応型ポーリング（作業中のみ短間隔）とし、Phase 2 で DO WebSocket を検討する。 | V-1 の実測（DO 0.068 GB-s/day ≪ 13,000 GB-s/day）と、実環境での D1 トランザクションおよび claim 競合の実測で成立を確認した。Phase 1 の UI 更新は DO を消費せず、実装も単純である。 |
| **入り口側（認証）** | 認証基盤・公開 URL | **Better Auth**（`AUTH_DB` 分離・セルフサインアップ無効・Cookie セッション）＋ **既存独自ドメインのサブドメイン**。既存独自ドメインを使用できない場合は `*.workers.dev` で開始する。VM 向けには別経路で **Cloudflare Access Service Token ＋ Runner Bearer Token** を使用する。 | `taskchute-platform` と同型であり、Phase 4 での合流が容易である。実 URL で Access と WSS の動作、および未保護経路の遮断を確認する。 |
| **実行役（Runner）** | ランタイム | **TypeScript / Node.js 22+**（`tsx` による実行、または `esbuild` による単一バンドル実行） | 現行の Muse VM では Node v24 の稼働実績がある（V-1/V-2 検証済み）。Workers・フロントエンドと型を共有でき、外部 Linux VM/PC にそのまま移設できる。 |
| **実行役（監督）** | プロセス監視 | **Muse ランタイムフック（5秒ポーリングシェルスクリプト）** | `watchdog-standard-2026-12-06.md` に準拠し、AI トークンを消費しない。外部移設時には、同等の `systemd` タイマーまたは監督ループに置換できる疎結合設計とする。 |
| **開発・配備** | テスト・品質・CI/CD | **Vitest**（単体・Workers/Miniflare 結合）+ **Playwright**（PC Web UI / Outbox E2E）+ **Biome**（または ESLint+Prettier）+ **GitHub Actions** + **Wrangler** | 役割文書 §9 の最小 CI（Lint・型チェック・ビルド・自動テスト）を無料枠とキャッシュで運用する。 |

### 1.2 リポジトリ構成と開発・配備フロー

#### リポジトリ構成（モノレポ）
```text
ai-chat-app/
├── apps/
│   ├── web/              # React 19 + Vite PC Web UI（将来 Android WebView/TWA・Tauri 核）
│   ├── worker/           # Cloudflare Workers API + Static Assets + Durable Object (RunnerHub)
│   └── runner/           # 移設可能な実行役デーモン + 4接続アダプタ (agy/chatgpt/muse/codex)
├── packages/
│   └── shared/           # 共通型、Zod スキーマ、能力表定義、状態 enum、プロトコル契約
├── migrations/
│   ├── app/              # APP_DB マイグレーション（SQL、連番管理）
│   └── auth/             # AUTH_DB マイグレーション（Better Auth 用）
├── ops/
│   └── watchdog/         # 見張り標準形スクリプト・設定テンプレート（VM 移設用含む）
└── docs/                 # 役割文書 §10 準拠（spec.md / architecture.md / adr/ / runbook.md）
```

#### 開発・配備の流れ（役割文書 §9 準拠）
1. **ローカル開発**：`wrangler dev --local`（Miniflare + ローカル D1/DO）、Vite dev server、ローカル Runner（ダミーアダプタまたは実 CLI）を使用する。
2. **CI（GitHub Actions・全 PR 必須）**：`pnpm lint` → `pnpm typecheck` → `pnpm test`（Vitest + Miniflare D1 原子性/競合テスト）→ `pnpm build` の順に実行する。
3. **ステージング確認**：PR または機能ブランチ単位でステージング Worker / ステージング D1 に配備し、Muse が実測と疎通確認を行う。本番データは持ち込まず、匿名シードを使用する。
4. **本番適用（人間承認必須）**：人間が `main` にマージした後、対象版・D1 マイグレーションの有無・切り戻し手順を特定する。人間の承認を得たうえで、GitHub Secrets と手動承認トリガーを使用する GitHub Actions で本番にデプロイする。

---

## 2. システム構成と Cloudflare⇄実行役プロトコル

### 2.1 全体アーキテクチャと責務分担

```mermaid
flowchart LR
  subgraph Client["クライアント（Phase 1: PC Web UI / PWA, Phase 2: Android APK）"]
    UI["React UI<br/>(メイン会話 / プロジェクト / 日付別タスク / ノート / 議場ボード)"]
    IDB[("IndexedDB<br/>Outbox")]
    UI <--> IDB
  end

  subgraph CF["入り口側（Cloudflare Free）"]
    Access["Cloudflare Access<br/>(VM 経路保護 / 任意で UI 外周)"]
    Worker["Cloudflare Workers<br/>(Static Assets + REST API + 認証 + 冪等受付)"]
    DO["Durable Object: RunnerHub<br/>(SQLite-backed + WebSocket Hibernation)"]
    AppDB[("D1: APP_DB<br/>(正本データ・確定会話履歴)")]
    AuthDB[("D1: AUTH_DB<br/>(認証セッション)")]
    R2[("R2 Storage<br/>[Phase 2] 資料・画像")]
    Worker --> AppDB
    Worker --> AuthDB
    Worker <--> DO
    Worker -. "Phase 2" .-> R2
  end

  subgraph VM["実行側（当面 Muse VM / 丸ごと移設可能）"]
    WD["見張り（Watchdog）<br/>5秒ポール + flock + サーキットブレーカー"]
    Runner["Runner デーモン<br/>(WS クライアント + 補完ポール + Claim/Lease/Session検証)"]
    subgraph Adapters["AI 実行アダプタ（設定駆動）"]
      A1["Gemini (agy)"]
      A2["ChatGPT (chatgpt_plan)"]
      A3["Muse (musegadget)"]
      A4["Codex (codex exec)"]
    end
    LocalState[("VM ローカル状態<br/>PID/BootID/HB/ブレーカー/トークンロック")]
    WD -. "死活監視・再起動" .-> Runner
    WD <--> LocalState
    Runner <--> LocalState
    Runner --> Adapters
  end

  subgraph Ext["外部サービス（Phase 2〜3・Worker 専有）"]
    FCM["FCM HTTP v1<br/>[Phase 2]"]
    GAPI["Google APIs<br/>(Calendar/Gmail/Drive)<br/>[Phase 3]"]
  end

  IDB -- "HTTPS (経路①: セッション認証)<br/>POST /messages (message_id)" --> Worker
  Runner -- "WSS (経路②: Access Service Token + Runner Bearer)<br/>アウトバウンド常時接続" --> Access
  Access --> DO
  Runner -- "HTTPS (経路②)<br/>Claim / Heartbeat / Complete" --> Access
  Access --> Worker
  Worker -. "Phase 2" .-> FCM
  Worker -. "Phase 3 (生トークンはVM非公開)" .-> GAPI
```

#### 責務分担の境界
- **クライアント**：入力体験、ローカル送信箱（IndexedDB）での未達投稿の保持と自動再送、楽観的更新、状態表示を担う。正本は持たない。
- **入り口側（Cloudflare Workers / D1 / DO）**：全業務データと**確定済み会話履歴の唯一の正本**を保持する。メッセージとジョブの原子的な受付と ACK、会話順序（`turn_seq` / `server_seq`）と設定スナップショットの固定、ジョブの排他 claim、世代管理、継続セッションの汚染判定、Runner への即時プッシュ、タスク整理結果の安全な反映を担う。Phase 2 では FCM と R2 の容量強制制御を、Phase 3 では Google OAuth、定期実行、承認キューを担う。**VM が完全停止しても閲覧・投稿受付・日付別タスク操作・ノート編集は継続する。**
- **実行側（Runner + 4アダプタ）**：アウトバウンド常時接続による起床、ジョブの claim、プロジェクト資料・確定済み会話履歴・メンバー設定の組み立て、**接続別の継続 ID の利用可否の検証（ローカル状態の確認を含む）と履歴の再構成**、CLI の呼び出し、ハートビートの送信、結果と実行セッション情報の書き戻しを担う。**永続正本は持たず、環境変数と接続設定を移せば別の VM や PC でそのまま起動できる。**

### 2.2 プッシュ構成（WebSocket Hibernation API 前提）

V-1 の実測値は DO Duration が 0.068 GB-s/day、無料枠が 13,000 GB-s/day である。この実測に基づき、`RunnerHub` には SQLite-backed の Durable Object を使用する。論理インスタンスは `idFromName("primary-runner-hub")` の単一インスタンスとする。

1. **接続確立**：Runner は起動時に `wss://<worker-host>/api/v1/runner/ws` へ接続し、Cloudflare Access Service Token ヘッダと Runner Bearer Token を提示する。Worker は認証を検証した後、接続を `RunnerHub` DO へ転送する。
2. **Hibernation 適用**：DO 側では通常の `ws.accept()` を使用せず、必ず **`ctx.acceptWebSocket(server, [runnerId])`** を使用する。プロトコルレベルの死活確認には **`ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`** を設定し、待機中の DO の起動と Duration 消費を 0 に保つ。
3. **単一アクティブ接続と旧接続の終了**：VM の入れ替えなどに伴う Runner の再起動で新規 WS 接続が確立されたとき、同一 `runner_id` の古いソケットが残っていれば、DO は明示的に `close(1000, "superseded")` を実行する。
4. **即時起床プッシュ（ベストエフォート）**：Worker は D1 にジョブをコミットした直後に、`RunnerHub` DO の `notifyJobQueued({ job_id, provider_id, queued_at })` を呼び出す。DO は接続中の Runner へ軽量な通知フレーム（`{"type":"job_wakeup","job_id":"...","provider_id":"..."}`）を送信する。**通知フレームは起床の合図に限り、本文や秘密を含めない。DO 通知が失敗しても投稿受付は成功として返す。ジョブ回収の正本は D1 とする。**
5. **欠落補完（低頻度ポーリング）**：Runner は次の 2 つのタイミングで必ず `POST /api/v1/runner/jobs/claim` を実行する。WS が未接続でも、HTTPS で通信できる限り補完ポーリングを実行する。
   - WS 接続の確立・再接続の直後。VM 入れ替え中の未取得ジョブを一括回収する。
   - 接続中・切断中の低頻度補完タイマーの作動時。既定は 60 秒ごととし、候補がなければ `204 No Content` を返す。

### 2.3 Outbox／ACK／冪等化・順序制御・セッション整合・書き戻しの具体プロトコル

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (IndexedDB Outbox)
  participant W as Worker + D1 (APP_DB)
  participant DO as DO (RunnerHub)
  participant R as Runner (VM)
  participant CLI as AI CLI Adapter

  C->>C: message_id (UUIDv7) 採番 & IDB保存 (state=queued)
  C->>W: POST /api/v1/conversations/:id/messages (Idempotency: message_id)
  W->>W: 認可後 operations 照合 (同ID同指紋=保存ACK / 異指紋=409)<br/>D1 db.batch(): server_seq/turn_seq採番 + messages + ai_jobs(設定固定) + operations
  W-->>C: 200 OK { ack: true, message_id, job_id, server_seq, turn_seq }
  C->>C: IDB state=acked 更新
  W--)DO: notifyJobQueued(job_id) [ベストエフォート・失敗でも受付成功]
  DO-->>R: WS {"type":"job_wakeup","job_id":"..."}
  R->>W: POST /api/v1/runner/jobs/claim { runner_id, runtime_env_id, capabilities }
  W->>W: D1 db.batch(): 先行turn_seq未終端を除外し原子的claim<br/>再claim時は旧セッションを dirty_uncommitted へ降格<br/>clean条件・履歴指紋一致時のみ継続セッション仮押さえ＋履歴境界・指紋固定
  W-->>R: 200 OK { job, lease_token, attempt_generation, session_plan, confirmed_history }
  R->>R: session_plan とローカル継続前提を検証<br/>(汚染/不在時は新規セッション＋確定履歴へ切替、再構成不可なら中断報告)
  R->>CLI: 接続契約に従い起動（継続 or 新規＋確定履歴）
  loop 実行中（15秒ごと）
    R->>W: POST /api/v1/runner/jobs/:id/heartbeat { lease_token, attempt_generation, progress }
  end
  CLI-->>R: 応答本文 + 実行セッション情報 (nullable) + 構造化提案
  R->>W: POST /api/v1/runner/jobs/:id/complete { lease_token, attempt_generation, result_id, payload_hash, session_outcome, payload }
  W->>W: D1 db.batch() 全文に世代ガード WHERE EXISTS(...) を付与:<br/>世代敗北時は messages / conversations / sessions / exp / jobs 全件 0 件<br/>勝者のみ結果保存・継続先確定(履歴指紋)・EXP計上を一括確定
  W-->>R: 200 OK { result_id, server_seq, committed: true } (旧世代は 409)
```

#### 各境界の確定ルール

1. **クライアント Outbox（経路①）**：
   - 送信ボタンの押下と同時に `message_id`（UUIDv7）を採番し、IndexedDB の `outbox` に `state = 'queued'` で永続化してから、画面に「送信中 / 未確認」として楽観的に表示する。
   - サーバーから `200/201 ACK` を受け取るまでは `outbox` から削除しない。`acked` へ遷移した後、サーバーの一覧と表示が一致した時点で削除する。
   - **通信断・5xx**：指数バックオフ（1s → 2s → 4s → ... 最大 30s）で再送する。`online` イベントで通信の復帰を検知した場合は即時に再送する。
   - **401（認証セッション切れ）**：Outbox のエントリは**削除せず**、`paused_auth` 状態にして再ログインの導線を表示する。再ログインの成功後に自動再送を再開する。
   - **400/422（恒久エラー）**：自動再送を停止し、`failed_permanent` として画面内に理由と「修正して再送／取り消し」を表示する。トーストだけでは通知を終えない。

2. **受付の原子性・冪等性・順序と設定の固定（Worker + D1 `db.batch()`）**：
   - 認可完了後、まず `operations` を `(app_user_id, operation_id)` で照会する。既存レコードがあり、**`request_fingerprint` が一致**する場合は、保存済みの `response_json` を変更せず `200 OK` で返す。**不一致の場合は HTTP 409 Conflict** を返す。
   - 新規受付では対話型トランザクションを前提とせず、実測済みの **D1 `db.batch()`（単一原子バッチ）** で以下を一括実行する。
     1. `conversations` の `last_server_seq = last_server_seq + 1`, `last_turn_seq = last_turn_seq + 1` を更新する。
     2. `messages` にユーザー投稿を INSERT する（`server_seq = conversations.last_server_seq`, `turn_seq = conversations.last_turn_seq`, `delivery_status = 'accepted'`）。
     3. AI 呼び出し対象メンバーごとに `ai_jobs` を INSERT する。同一投稿から複数メンバーを同時指名した場合、全員に同一の `turn_group_id`（＝投稿 `message_id`）と同一の `turn_seq` を付与する。あわせて、**受付時点の対象メンバー・`provider_id`・実効設定（`effective_model` / `effective_effort` / `effective_custom_prompt` / `effective_config_hash`）をジョブ行に固定**し、後からのメンバー設定変更や再試行で入力が意図せず変わることを防ぐ。
     4. `operations` に `request_fingerprint` と ACK ペイロード（`message_id`, `job_ids`, `server_seq`, `turn_seq`）を INSERT する。
   - 並行リクエストの集中により `operations` / `messages` の一意制約違反が発生した場合、バッチ全体がロールバックされる。再照会し、指紋が一致すれば保存済みの ACK を、不一致なら `409` を返す。
   - D1 コミット後の `RunnerHub` DO への `notifyJobQueued` が失敗しても、受付エラーとはしない。
   - 会話一覧の取得と差分同期には **`(conversation_id, server_seq)`** を使用し、UUIDv7 や端末時刻を厳密な順序の判定には使用しない。

3. **会話順序を組み込んだ原子的 Claim と履歴境界の固定（Worker ⇔ Runner）**：
   - 次の条件をすべて満たすジョブ `j` を、`turn_seq ASC, created_at ASC` 順に選出して claim する。
     1. **実行可能状態**：`j.status = 'queued'`、または `(j.status = 'running' AND j.lease_expires_at <= now AND j.retry_policy = 'at_least_once' AND j.attempt_generation < j.max_attempts)`。
     2. **会話順序ガード（先行ターン完了待ち）**：同一 `conversation_id` に、`prev.turn_seq < j.turn_seq` かつ未終端（`status IN ('queued', 'running', 'handoff', 'waiting_approval', 'manual_review')`）のジョブ `prev` が**存在しないこと**。通常投稿は先行ターンが終端するまで必ず直列化され、**同時指名（同一 `turn_group_id`・同一 `turn_seq`）のメンバー間だけ**が並列実行される。
     3. **同一メンバー二重実行ガード**：同一 `conversation_id`・同一 `target_member_id` で `running` の別ジョブが存在しないこと。
   - Claim は D1 `db.batch()` で原子的に確定する。`ai_jobs` 更新文の `changes === 1` を得たワーカーのみが claim に成功する（`lease_token`＝新規 UUID、`attempt_generation += 1`、`lease_expires_at = now + 60s`）。
   - **履歴採録ルールの統一（境界計算・履歴取得・再利用判定の 3 か所で共通）**：
     - **応答なしで終端したユーザー投稿（取消・失敗等）も、D1 に受理・確定保存され、画面に表示されたユーザー発言として履歴に含める。**
     - 履歴採録対象（`history_eligible`）は **`(sender_type = 'user' AND delivery_status = 'accepted') OR (sender_type = 'ai_member' AND delivery_status = 'completed')`** とする。中断済みの途中出力 `delivery_status = 'cancelled'` および失敗 `failed` は採録対象外とする。**境界計算・履歴取得・履歴指紋計算（再利用判定）の 3 か所すべてで同一の述語を使用する。** これにより、応答なしで終端した先行投稿が後続の応答確定時に初めて履歴へ現れる不整合を防ぐ。
   - **履歴境界と先行履歴指紋の固定**：初回 claim 時（`history_cutoff_turn_seq IS NULL`）に、対象ジョブが参照する確定済み履歴の境界と順序付き履歴指紋をジョブ行に固定する。
     - `history_cutoff_turn_seq = j.turn_seq`
     - `history_cutoff_server_seq` ＝ 同一会話内で `turn_seq < j.turn_seq` かつ上記 `history_eligible` 条件を満たすメッセージの最大 `server_seq`（先行ターンなしなら `0`）
     - `base_history_fingerprint` ＝ 今回の新規ユーザー投稿（`id = j.message_id`）を除いた、同一 `conversation_id` の確定済み採録履歴（`turn_seq < j.history_cutoff_turn_seq AND server_seq <= j.history_cutoff_server_seq AND history_eligible` を `ORDER BY turn_seq ASC, server_seq ASC` で並べた列）から算出した順序付き履歴指紋（累積ハッシュ：`H_0 = empty`、`H_i = SHA-256(H_{i-1} || canonical(id, turn_seq, sender_type, sender_member_id, sha256(content_md)))`）
   - **履歴取得条件**：Worker が Runner へ渡す `confirmed_history` は、同一 `conversation_id` のうち **`((turn_seq < j.history_cutoff_turn_seq AND server_seq <= j.history_cutoff_server_seq AND history_eligible) OR id = j.message_id)`** を満たすメッセージを **`ORDER BY turn_seq ASC, server_seq ASC`** で取得したものとする。先行ターンの採録対象（応答なしで終端した確定ユーザー投稿を含む）は漏れなく一貫して含まれ、後からキューに積まれた後続投稿（`turn_seq > j.turn_seq`）や同時指名の他メンバーの応答は含まれない。

4. **継続セッションの補助状態化と汚染防止ルール**：
   - **基本原則**：会話の正本は D1 の確定済み `messages` である。各接続の継続 ID（`ai_execution_sessions.provider_session_id`）は、毎回履歴を送り直すコストを下げるための**再利用可能な補助状態**とする。
   - **継続 ID の再利用条件（すべて満たす場合のみ `session_plan.mode = 'reuse_provider_session'`）**：
     1. 対象接続が継続セッションに対応し（`ai_providers.supports_server_session = 1`）、実際に渡した履歴・入力・確定応答に基づく順序付き履歴指紋の照合機構を備えていること。**指紋照合の機構を持てない接続では継続 ID の再利用を無効にする。** `reuse_provider_session` は許可せず、`fresh_with_history` または `client_history_replay` のみを許可する。
     2. **初回試行であること（`j.attempt_generation == 0` からの claim）**。再 claim（`attempt_generation >= 1`）では、旧試行が AI 側でターンを進めた可能性があるため、直前の試行に紐づいた継続 ID は**再利用しない**。
     3. 同一 `(conversation_id, member_id)` の直近セッション `s` が **`continuity_state = 'clean'`** かつ **`in_flight_job_id IS NULL`** であること。
     4. **順序付き履歴指紋が完全に一致すること**。すなわち、`s.synced_history_fingerprint IS NOT NULL` かつ **`s.synced_history_fingerprint == j.base_history_fingerprint`** であること。前回確定時にそのセッションへ実際に引き継いだ履歴・入力・確定応答から算出した順序付き指紋と、今回の claim 時に新規ユーザー投稿（`id = j.message_id`）を除いた D1 採録履歴（#3 の統一採録ルール）から同じ方法で算出した指紋を照合する。末尾の `synced_through_turn_seq` / `synced_through_server_seq` の一致だけでは、同時指名で他メンバーの応答を欠くセッションを検出できないため、再利用条件には使用しない。
     5. **`s.effective_config_hash == j.effective_config_hash`** であること（モデル・推論レベル・カスタムプロンプト・資料前提が変わっていないこと）。
     6. **実行環境の前提が一致すること**。VM ローカル状態に依存する接続では、`s.runtime_env_id == runner.runtime_env_id` であり、さらに Runner が CLI 起動前にローカルの継続実体の存在を確認できること（詳細は §2.4 の接続別契約）。
   - **仮押さえと汚染マーク（claim 時の D1 バッチ内処理）**：
     - 再利用条件を満たして `s` を割り当てる場合、claim バッチ内で `s.in_flight_job_id = j.id`, `s.in_flight_generation = j.attempt_generation + 1` を設定する。
     - **lease 失効後の再 claim 時**に、旧試行が使用していたセッション `s_prev`（`s_prev.in_flight_job_id = j.id` または `j.execution_session_id = s_prev.id`）が存在する場合は、再 claim バッチ内で直ちに **`s_prev.continuity_state = 'dirty_uncommitted'`, `s_prev.invalidated_reason = 'lease_expired_before_commit'`, `s_prev.in_flight_job_id = NULL`** に更新する。以後、どのジョブからも再利用できない。
   - **新規セッション＋確定済み履歴再構成へのフォールバック（`session_plan.mode = 'fresh_with_history'`）**：
     - 再利用条件のいずれかを満たさない場合、Worker または起動前検証を行った Runner は旧 `provider_session_id` を破棄し、**新規セッションに `confirmed_history`（D1 確定済み履歴）を渡して実行**する。該当する場合には、再 claim、設定変更、順序付き履歴指紋の不一致、VM 移設によるローカル状態の喪失などがある。履歴指紋の不一致には、同時指名による他メンバーの応答の欠落、別メンバーの発言による分岐、応答なしで終端したユーザー投稿の介在を含む。
   - **再開不能（`SESSION_UNRESUMABLE`）の明示停止**：
     - 履歴を安全に再構成できない接続・ケースでは、**通知せずに履歴を削ったり、空の文脈で続行したりしない。** §2.4 の接続別条件に従い、確定履歴がコンテキスト／インライン上限を超える場合や、非テキスト添付やツール副作用の途中状態に依存し、テキストの再送では安全に復元できない場合などが該当する。Runner は CLI を起動せずに `fail`（`error_code = 'SESSION_UNRESUMABLE'`）を報告し、ジョブを **`unresumable`**（要対応）へ遷移させ、UI に理由と次の行動（要約して新規会話で続行／手動再送／キャンセル）を表示する。
   - **同時指名時の継続 ID 非再利用と履歴採録の一貫性**：
     - 同一ターンでメンバー A・B を同時指名し、B が先に、A が後に応答を確定した次のターンで A を指名した場合、**B の応答を受けていない A の継続 ID は再利用しない。** 設定・実行環境が同一であっても、確定順が逆であっても同じとする。指紋が一致しないため、`fresh_with_history` で B の応答を含む D1 確定済み履歴から実行し、安全に再構成できない場合は `SESSION_UNRESUMABLE` で停止する。
     - 応答なしで終端した先行ユーザー投稿（取消・失敗等）が存在する場合も、境界計算・履歴取得・再利用判定（指紋計算）の 3 か所に同一の採録ルール（`history_eligible`）を適用する。後続の応答確定時に先行投稿が初めて履歴に現れることはなく、先行投稿を欠く継続 ID は誤って再利用されない。

5. **結果確定の原子性（競合敗北時のゼロ件保証）と冪等性**：
   - `complete` は `lease_token`, `attempt_generation`, `result_id`（`job_id + ":" + attempt_generation`）, `payload_hash`（SHA-256）, `session_outcome`（実際に使用したモード・新規または継続 `provider_session_id`・失効した旧セッション ID 等）を送る。
   - Worker は D1 `db.batch()` の**すべての書き込み文に共通の世代検証ガード** `WHERE EXISTS (SELECT 1 FROM ai_jobs WHERE id = ?job_id AND status = 'running' AND lease_token = ?lease_token AND attempt_generation = ?gen)` を埋め込む。**`ai_jobs` 本体の `completed` への更新を最後に行う**よう、次の順序で実行する。
     1. ガード付き `UPDATE conversations SET last_server_seq = last_server_seq + 1, ... WHERE id = ?conv_id AND EXISTS (<世代ガード>)`
     2. ガード付き `INSERT INTO messages (...) SELECT ..., c.last_server_seq, ... FROM conversations c WHERE c.id = ?conv_id AND EXISTS (<世代ガード>)`
     3. ガード付き `INSERT/UPDATE ai_execution_sessions`：実際に引き継いだ履歴（`j.base_history_fingerprint`）・今回のユーザー入力（`j.message_id`）・今回の確定応答（`result_message_id`）から #3 と同一方式で算出した順序付き履歴指紋 **`synced_history_fingerprint`** と、今回実行で確定した継続先（`provider_session_id`, `continuity_state = 'clean'`, 参考境界 `synced_through_turn_seq = j.turn_seq`, `synced_through_server_seq = c.last_server_seq`, `last_committed_job_id = ?job_id`, `in_flight_job_id = NULL`, `in_flight_generation = NULL`, 各種メトリクス）を**結果保存と同じバッチで確定する**。起動前検証で旧セッションを破棄した場合は、旧行の `continuity_state = 'expired'` への更新も同じガード付きで含める。
     4. ガード付き `INSERT INTO exp_events ... SELECT ... WHERE EXISTS (<世代ガード>)` およびガード付き `UPDATE ai_members / app_users ... WHERE EXISTS (<世代ガード>)`
     5. **最終文**：`UPDATE ai_jobs SET status = 'completed', execution_session_id = ?final_session_id, result_id = ?result_id, result_payload_hash = ?hash, result_message_id = ?msg_id, ended_at = ?now, ... WHERE id = ?job_id AND status = 'running' AND lease_token = ?lease_token AND attempt_generation = ?gen`
   - **保証される性質**：
     - 世代検証に失敗した場合（旧世代の遅着 `complete`、既に別世代が再 claim 済み、既に取消済み）、バッチ内の**全 SQL の `WHERE EXISTS (<世代ガード>)` が偽となり、会話連番・応答メッセージ・セッション更新・EXP・ジョブ更新はすべて厳密に 0 件**となる。無条件の INSERT を並べてから `changes` を確認する実装は禁止する。
     - 最終文の `changes === 1` なら `200 OK { result_id, server_seq, committed: true }` を返す。
     - 最終文の `changes === 0` の場合は `ai_jobs` を再照会する。`status = 'completed' AND result_id = ?result_id AND result_payload_hash = ?hash` を満たし、かつ確定済み世代と一致する場合に限り、冪等 ACK（`200 OK`）を再発行する。異世代・異ハッシュ・`cancelled` 等の場合は **HTTP 409 Conflict** を返す。

6. **自動再実行禁止の境界（外部副作用ジョブ）**：
   - 会話応答・タスク整理案生成・下書き作成は `retry_policy = 'at_least_once'` とし、lease 失効後に最大 `max_attempts` 回（初期値 3）まで再 claim できる。
   - 外部サービスへの書き込み・承認済み実行・端末操作など、副作用が非冪等なジョブは `retry_policy = 'manual_review_on_unknown'` とする。lease 失効時は自動で再実行せず、**`status = 'manual_review'`** へ遷移させ、人間の確認を待つ。

7. **実行中の中断・追加送信の振る舞い**：
   - **手動停止（中断）**：UI から `POST /api/v1/jobs/:id/cancel` を送ると、待機中（`queued`）のジョブは直ちに `cancelled` へ遷移する。実行中（`running`）のジョブは D1 上で `cancel_requested = 1` とし、DO 経由で Runner に `job_cancel` を通知する。次回の heartbeat 応答でも中断要求を伝える。Runner は子プロセスに SIGTERM を送り、猶予後に SIGKILL を送る。**途中まで受信済みの本文があれば、「中断済み（途中まで）」として残す。** 中断により AI 側のターン状態が不確定になるため、使用していた継続セッションは `dirty_uncommitted` へ遷移させる。
   - **実行中の追加送信**：既存の実行を強制中断せず、**同一会話の後続ターン（`turn_seq + 1`）としてキューに積む。** claim の順序ガードにより先行ターンの終端まで自動的に待機し、同時指名の場合のみ同一 `turn_group_id` 内でメンバー単位に並列実行する。

### 2.4 4つの AI 接続アダプタの実行仕様と継続セッション契約（引き継ぎ §2 準拠）

実行役は共通の `AiAdapter` インターフェースを実装する。接続ごとの制約と継続セッション契約はアダプタ層に閉じ込める。

#### 2.4.1 接続別の実行・能力仕様

| 接続 | 実行コマンド | メンバー設定の適用方法 | 成否判定・固有ガード | 取得可能な実行情報 |
|---|---|---|---|---|
| **Gemini (`agy`)** | `agy` CLI (`--output-format stream-json`) | ・毎ターン `--model` と `--effort` を**必ず再指定**<br>・メンバー別一時作業ディレクトリに `AGENTS.md` / `GEMINI.md` とプロジェクト資料を配置して起動 | ・**exit 0 のみ信用禁止**：`stream-json` の `status == "SUCCESS"` かつ応答非空で成功判定<br>・`--settings` 上書きで `permissions.allow` をゼロ化（多層防御）<br>・`--sandbox` は前提にしない（VM AppArmor 制約）<br>・認証ハング 60s 対策で `--print-timeout` を予算化<br>・コールドスタート 8〜11s を前提に UI 待ち表示 | `conversation_id`, `init.model`, `usage` (input/output/thinking/cache_read/total), `duration_seconds`, `num_turns`, `agy usage --json`（残量） |
| **ChatGPT (`chatgpt_plan`)** | 改修済み `chatgpt_plan` ラッパー | ・`--model` を毎回明示、`--effort` 指定<br>・`--instructions` / `--instructions-file` でカスタムプロンプト送信<br>・プロジェクト資料は本文コンテキストへインライン化 | ・**トークンリフレッシュ単一書き手ロック（`flock`）必須**：401/失効時の並行回転による認証チェーン破壊を防止<br>・HTTP 400（unsupported effort 等）は設定エラーとして即通知 | `response_id`, `response_model`, `response_effort`, `usage`（欠落時は `null`）。残量取得不可 |
| **Muse (`musegadget`)** | `musegadget` CLI (`send-user-msg --session-id <uuid> --wait`) | ・**モデル／推論レベル／カスタムプロンプトの指定口なし（非対応）**<br>・プロジェクト資料は本文インライン化のみ<br>・役割コンテキストを本文先頭に添える場合は「メンバー設定」ではなく「プロンプト文脈」として明示区別 | ・デーモン停止時は ~0.4s で exit 1 失敗→再試行対象または障害通知<br>・タイムアウト（exit 3）検知<br>・生ストリーム購読時は `delta.message_done` で全文回収＋`metadata.model` を読み取り専用観測 | `session_id`（自前UUID）, `observed_model`（生ストリーム時のみ、選択不可）。**トークン使用量・effort・ターン数は常に `null`** |
| **Codex (`codex exec`)** | 恒常配置バイナリ（環境変数 `CODEX_BIN`、既定 `~/workspace/tools/codex/`） | ・`-m <model>`、`-c model_reasoning_effort="..."`<br>・作業ディレクトリの `AGENTS.md` によりカスタムプロンプト適用 | ・**ツール失敗でも exit 0 があり得る**：JSONL 内の `item.type="error"` と出力本文で成否判定<br>・stderr のモデル一覧リフレッシュ timeout 警告を失敗扱いしない<br>・`--sandbox` は `resume` サブコマンドより前に配置 | `thread_id`, `turn.completed.usage`, ロールアウト JSONL (`~/.codex/sessions/`) から `turn_context.model` / `rate_limits` 補助取得 |

#### 2.4.2 接続別の継続セッション契約（再利用条件・VM 交換/移設後の再開可否・履歴再構成可否）

すべての接続で **D1 の確定済み会話履歴（`messages`）を正本**とし、継続 ID は補助状態とする。継続 ID は、初回試行で `clean` かつ順序付き履歴指紋が一致し、接続別の再利用条件をすべて満たす場合にのみ再利用する。指紋を照合できない接続では再利用を無効にする。別環境で継続 ID のみでは再開できない場合は、新規セッションと確定済み履歴からの再構成に自動で切り替える。履歴を安全に再構成できない場合は `SESSION_UNRESUMABLE` で停止する。

| 接続 | 継続 ID の形式と保管境界 | 継続 ID の再利用条件（`reuse_provider_session`） | VM 交換・別 VM 移設後の同一 ID 再開可否 | 汚染疑い・ID 喪失時の履歴再構成可否と方法 | 再開不能（`SESSION_UNRESUMABLE`）となる条件と扱い |
|---|---|---|---|---|---|
| **Gemini (`agy`)** | `conversation_id`（`--conversation <id>`）。**ローカル状態依存（Codex と同型）**：継続実体はローカルファイル `~/.gemini/antigravity-cli/conversations/<conversation_id>.db` に保存される（Muse 実環境照合で確定）。 | §2.3 #4 の全条件（初回試行、`clean`、順序付き履歴指紋一致、設定指紋一致、指紋照合対応）＋ **`runtime_env_id` 一致および起動前チェックで該当ローカル会話ファイル（`~/.gemini/antigravity-cli/conversations/<conversation_id>.db`）が存在することを確認** ＋ 毎ターン `--model`/`--effort` 再指定。 | **ローカル状態依存（同一 VM 永続ホーム保持は実測成立）**：<br>・同一 VM の入れ替え（永続ホーム保持）での同一 `conversation_id` 再開は**実測成立**（再利用可）。<br>・別 VM 移設先でローカル状態を持たない場合、**起動前検証で不在なら再利用せず新規セッション＋履歴再構成へ自動切替**。 | **可能**。<br>`--conversation` を指定せず新規セッションを起動し、D1 の `confirmed_history` を構造化会話履歴（ロール・発話者・確定本文）としてプロンプトまたは一時作業ディレクトリ内の読み取り専用履歴ファイルで渡す。 | ・確定済み履歴がコンテキスト安全上限を超過し、欠落なしに再構成できない場合。<br>・未確定の中間ツール実行状態に依存するタスク。<br>・OAuth プロファイル破損／要再認証。<br>→ **黙って続行せず「再開不能」停止**＋理由と次アクション表示。 |
| **ChatGPT (`chatgpt_plan`)** | **継続 ID なし**（`provider_session_id = NULL`, `session_mode = 'client_history_replay'`, `store: false` 固定）。 | **該当なし**（サーバー側継続状態を持たないため、継続 ID 汚染・未確定ターン残留は構造上発生しない）。 | **ID 再開不要（移設性高）**：<br>認証トークン（プロファイル＋`flock` 保護）があれば、VM 交換・別 VM 移設後も D1 確定履歴からそのまま再試行・継続できる。 | **常に D1 確定済み履歴から構成（可能）**。<br>毎ターン `confirmed_history`（`turn_seq` / `server_seq` 境界固定）をウィンドウ再送する。 | ・確定済み履歴がモデルの入力トークン安全上限を超過し、黙って先頭を削ると指示前提が壊れる場合。<br>・トークン失効で手動再認証が必要な場合。<br>→ **黙って切り詰め続行せず「再開不能」停止**（要約／新規会話開始／再認証の選択を提示）。 |
| **Muse (`musegadget`)** | Runner 採番の UUID（`--session-id <uuid>`）。musegadget デーモン（専用ユーザー・状態ディレクトリ・ソケット）＋ Relay 経由が前提。 | §2.3 #4 の全条件（初回試行、`clean`、順序付き履歴指紋一致、指紋照合対応）＋ **同一 `runtime_env_id` で musegadget デーモンが稼働中であること**。再 claim 時は旧 UUID がサーバー/デーモン側で進んだ可能性があるため**再利用絶対禁止**。 | **未実測のため安全側（不可扱い）とする**：<br>・同一 VM 入れ替え時のデーモン状態の保持と、別 VM へデーモンごと移設した場合の同一 UUID での再開は未実測のため、いずれも不可扱いとする。<br>・移設先でデーモン自体が動かない場合は本接続自体が利用不可。デーモンは動くが UUID 継続が保証されない場合は新規 UUID＋履歴再構成へ切替。 | **条件付き可能（制約あり）**。<br>新規 UUID を採番し、D1 確定済み履歴を「【引き継ぎ会話履歴】」として本文先頭へロール付きテキストでインライン埋め込みして送信する（独立した履歴 API がないため本文長制約を受ける）。 | ・確定済み履歴が本文インライン安全上限を超える場合。<br>・過去の画像添付（`--image`）等、テキスト再送だけで安全に復元できない文脈に依存する場合。<br>・移設先で musegadget デーモンが利用不能な場合。<br>→ **黙って履歴欠落のまま続行せず「再開不能」停止**＋UI 通知。 |
| **Codex (`codex exec`)** | `thread_id`（`codex exec [--sandbox ...] resume <thread_id>`）。`~/.codex/sessions/` 配下の rollout JSONL にローカルセッション状態が保存される。 | §2.3 #4 の全条件（初回試行、`clean`、順序付き履歴指紋一致、設定指紋一致、指紋照合対応）＋ **Runner が起動前に `~/.codex/sessions/` 内に該当 `thread_id` の rollout ファイルが存在することを確認**。 | **ローカル状態依存（要 Muse 実機照合）**：<br>・`~/.codex/sessions/` が永続化されている VM 交換なら再利用候補。<br>・別 VM 移設で `~/.codex/sessions/` を引き継がない場合、`thread_id` だけでは再開できないため、**起動前チェックで不在なら `resume` を試みず新規セッション＋履歴再構成へ自動切替**。 | **可能（テキスト会話範囲）**。<br>`resume` を使わず新規セッションを起動し、D1 の `confirmed_history` をプロンプト／作業ディレクトリ内の参照履歴ファイルとして渡す。 | ・確定済み履歴がコンテキスト安全上限を超える場合。<br>・旧セッション内で行われた読み取り以外のワークスペース副作用やツール途中状態に依存する場合。<br>→ **黙って続行せず「再開不能」停止**＋UI 通知。 |

> **履歴再構成の共通安全ルール**：新規セッションへ確定済み履歴を渡して再試行する場合も、Worker が生成した `confirmed_history` の範囲（`turn_seq` / `server_seq` 境界）を厳守する。再構成後の履歴サイズが接続ごとの既定上限（初期値は機能別設計に従う）を超える場合は、自動で切り捨てず `SESSION_UNRESUMABLE` で停止する。

---

### 2.5 実行役の再開手順と見張り標準形との接続（`watchdog-standard-2026-12-06.md` 準拠）

現行の Muse VM は中央値約 127 分（約 2 時間おき）で入れ替わり、その際に全プロセスが停止する。本番の実行役は VM の入れ替えを通常動作として扱う。**AI 応答取得後・D1 確定前に VM が停止した場合も、継続セッションを汚染せずに処理を収束させる。**

#### 状態ファイル配置（VM 入れ替えを跨ぐ領域と一時領域の分離）
- VM 入れ替えを跨いで永続化する領域（`RUNNER_STATE_DIR`）と、揮発してよい一時領域（`RUNNER_TMP_DIR`）を分離する。
- `runner.identity.json`：Runner が起動時に `{ boot_id, pid, proc_start_ticks, started_at, runner_id, runtime_env_id }` を書き込む。見張りはこの情報でプロセスの同一性を照合する。
- `runner.heartbeat.json`：Runner が 2〜5 秒ごとに `{ ts, ws_connected, active_jobs_count, last_claim_at }` を原子的リネームで更新する。
- `watchdog.lock`：非ブロッキング `flock` 用のロックファイル。子プロセスには FD を継承させない。
- `watchdog.breaker.json`：サーキットブレーカーの状態 `{ attempts: [ts...], tripped_at, trip_id, pending_wake_id }` を記録する。**VM 入れ替えを跨いで状態を保持し、入れ替えではブレーカーを解除しない。**
- `chatgpt-auth.lock`：`chatgpt_plan` のトークンリフレッシュ用の排他ロック。

#### 見張りフック（5秒ポーリング）の動作と Runner の起動・再開シーケンス
1. **見張り（5秒ごと）**：
   - 多重実行を防ぐため、`flock -n` の取得に失敗した場合は即座に終了する。
   - `runner.identity.json` の `boot_id`、`pid`、プロセス開始時刻を、`/proc/sys/kernel/random/boot_id` と `/proc/<pid>/stat` の情報で照合する。補助情報として `/proc/<pid>/cmdline` を参照する。
   - **対象プロセスが不在の場合（VM 入れ替えまたはプロセス停止）**：ハートビートの陳腐化を待たずに再起動手順を実行する。
   - **対象プロセスが生存し、ハートビートが 180 秒間更新されていない場合**：直ちに追加起動せず、旧プロセスに SIGTERM を送る。停止を確認できた場合にのみ再起動し、停止できない場合は起動せずに通知する。
   - **再起動順序（固定）**：サーキットブレーカーの上限（10 分以内に 4 回）を確認し、今回の試行を `watchdog.breaker.json` に保存する。保存に失敗した場合は起動しない。保存後にロック FD を閉じて Runner を起動し、ハートビートが更新されるまで最大 30 秒待つ。
   - **ブレーカー作動時**：再起動と通常の wake を停止する。作動 1 件につき 1 回の重要通知を `pending_wake_id` として保持し、基盤が受理するまで次回以降のポーリングで再試行する。
2. **Runner 起動直後の再開手順（継続セッション汚染防止込み）**：
   - 残存する孤児子プロセス（旧アダプタの実行プロセス等）を片付け、現在の `runtime_env_id` を含む `runner.identity.json` と `runner.heartbeat.json` を初回書き込みする。
   - Cloudflare の `RunnerHub` に WSS で接続する。WS で接続できなくても HTTPS 経路が利用できる場合は、補完ポーリングを稼働させる。直ちに `POST /api/v1/runner/jobs/claim` を実行し、停止から復帰までの空白期間（実測で典型 20〜24 秒）に溜まった新規ジョブと lease が失効したジョブを回収する。
   - **VM 停止直前に実行中だったジョブの扱い**：
     - 旧 Runner が AI 応答を取得した直後、`complete` の D1 確定前に VM が停止した場合、そのジョブは D1 上で `status = 'running'` のまま lease が失効する。
     - lease の失効後に新 Runner が再 claim（`attempt_generation += 1`）すると、Worker は旧試行が使用していた継続セッションを **`dirty_uncommitted`** に降格し、`session_plan.mode = 'fresh_with_history'` と D1 の確定済み履歴（`confirmed_history`）を返す。
     - 新 Runner は汚染の疑いがある旧 `provider_session_id` を一切再利用しない。接続別契約（§2.4.2）に従い、履歴を再構成できる場合は新規セッションで再試行し、再構成できない場合は `SESSION_UNRESUMABLE` を報告する。
     - 旧 Runner が遅れて `complete` を送った場合は、世代検証ガードにより 409 で拒否する。D1 への書き込みは全テーブルで 0 件とする。
   - Worker に `POST /api/v1/runner/heartbeat` を送り、UI の「全体稼働インジケータ」を直ちにオンラインへ戻す。

### 2.6 接続断時の扱い・状態定義・可観測性（引き継ぎ §7・役割文書 §4(4) 準拠）

#### 共通ステータス定義（会話画面・日付別タスク・議場ボードで統一）
UI では、**人の対応なしに進む状態は静かに表示し、人が対応しないと進まない状態は注意を引く表示にする。**

| 内部ステータス | UI 表示ラベル | 分類 | 接続断・異常時の振る舞い |
|---|---|---|---|
| `queued_local` | 送信待ち（送信箱） | 未達（要再送） | オフライン中は IndexedDB に保持し、復帰で自動再送。失敗時は本文を残し手動再送可。 |
| `queued` | 受付済み（待機中） | 静かな待機 | D1 保存済み。VM 停止中でも欠損しない。先行ターン完了後・VM 復帰で自動回収。 |
| `running` | 作業中（経過時間） | 静かな待機 | 不確定プログレス＋経過時間表示（残り時間は原則表示しない）。途中本文の保証範囲は §5.13 で確定。 |
| `handoff` | AI 間連携中 | 静かな待機 | バトン元・ホップ数（例 `2/5`）を表示。手動停止ボタンを常設。 |
| `waiting_approval` | 承認待ち | **要対応** | 議場・承認タブで強調表示。**清志の日付別タスク一覧には無断で自動挿入しない。** |
| `manual_review` | 要確認停止 | **要対応** | 結果不明の外部変更・不確定障害で自動再実行を停止した状態。再実行／破棄を人間が選択。 |
| `unresumable` | 再開不能 | **要対応** | 継続セッション汚染・移設後の実体喪失等で履歴を安全に再構成できず自動続行を停止した状態。**黙って続行せず**、理由と次の行動（要約して新規会話で続行／手動再送／取り消し）を表示。 |
| `completed` | 完了 | 完了 | バックグラウンド完了時はバッジ／トースト通知。 |
| `failed` | 失敗 | **要対応** | 「何が起きたか＋次の行動（再試行／設定確認／再認証）」の型で表示。色だけに頼らない。 |
| `cancelled` | 中断済み | 完了系 | 途中出力が回収できた場合は「中断済み（途中出力）」として区別表示。 |

#### 可観測性（ログ・メトリクス・通知）
- **相関 ID**：すべてのリクエスト・ジョブ・CLI 呼び出しに `message_id` / `job_id` / `turn_seq` / `attempt_generation` / `execution_session_id` / `session_recovery_mode` を引き継ぎ、構造化 JSON ログに出力する。秘密値・トークン・本文の無制限ダンプは禁止する。
- **Workers 側**：認証失敗（過負荷防止のための集約対象）、承認実行、ジョブ手動停止、継続セッションの `dirty_uncommitted` 降格と `unresumable` 停止、lease 期限切れスイープ、R2 上限ブロックを重要イベントとして `audit_logs` テーブルに記録する。
- **VM 側**：Runner の接続状態と最終ハートビート時刻を Worker（`runner_heartbeats`）へ定期的に報告する。UI 上部の稼働インジケータには「オンライン／オフライン（最終応答 ○秒前）／送信箱未達 N 件」を常時表示する。
- **異常通知**：サーキットブレーカー作動、VM ハートビート途絶（閾値例：3 分超）、認証失効（`agy` / `chatgpt_plan`）、`unresumable` の発生は、見張り wake と UI 警告バナーで通知する。Phase 2 以降は Android FCM にも通知する。

---

## 3. データモデル（Cloudflare D1 スキーマ設計）

### 3.1 設計原則（最初から全体像を保持＋`taskchute-platform` 親和性）

1. **DB 分離**：認証用の `AUTH_DB` と業務正本の `APP_DB` は分離し、`taskchute-platform` と同型の構成とする。本アプリ専用の `AUTH_DB` と `APP_DB` を独立して立ち上げ、Phase 4 で統合する。`APP_DB` 側は `app_users(id, auth_subject_id, ...)` を介して認証主体に紐づける。単一利用者の構成でも、将来の統合を妨げない設計とする。
2. **主キーと時刻・順序**：業務エンティティの単独 ID は原則として `TEXT PRIMARY KEY`（**UUIDv7**）とする。**会話内の厳密な順序・一覧取得・差分同期には、D1 が採番する `turn_seq`（投稿ターン順）および `server_seq`（確定順）を使用する**。UUIDv7 や端末時刻は厳密な順序付けに使用しない。
3. **マイグレーション肥大化防止**：`status` / `command_type` / `job_type` / `continuity_state` など、取り得る値が変化し得る列挙型の項目は、DB 側で `CHECK (... IN (...))` を付けずに `TEXT NOT NULL` とし、Zod スキーマで厳格に検証する。
4. **接続能力差の表現**：`ai_providers` に接続ごとの能力フラグ（`supports_model_selection`, `supports_effort_selection`, `supports_custom_prompt`, `supports_usage_reporting`, `supports_server_session`, `supports_file_injection`, `supports_streaming`, `observed_model_only`）を保持し、UI の入力欄制御と Runner の引数生成の単一正本とする。
5. **D1 確定会話正本と継続セッションの補助状態化**：①アプリ内の会話（`conversations` と確定済み `messages`）を唯一の正本とする。②AI 実行側のセッションは**再利用可能な補助状態**として、独立したテーブル `ai_execution_sessions` に格納する。`ai_execution_sessions` には、順序付き履歴指紋（`synced_history_fingerprint`）、参考用の反映済み確定境界（`synced_through_turn_seq` / `synced_through_server_seq`）、汚染状態（`continuity_state`）、実行中ロック（`in_flight_job_id` / `in_flight_generation`）、設定指紋（`effective_config_hash`）、実行環境識別子（`runtime_env_id`）を保持し、結果確定と同一の D1 バッチで更新する。取得できない項目（Muse の使用量・実モデルなど）は、すべて `NULL` を許容する。
6. **清志のタスクシュート保護不変条件**：`tasks.owner_type = 'user'` の行の作成および並び替えは、清志の直接操作、または清志が確認したタスク整理の反映によってのみ行う。AI の承認待ち（`approval_requests` / `ai_jobs.status = 'waiting_approval'`）から自動挿入する経路は設けない。
7. **マイグレーションの分離と採番**：初回マイグレーション `0001_phase1_initial.sql` は、確定済みの Phase 1 の16テーブルと16明示インデックスのみを含む。`audit_logs` は含め、`runner_heartbeats`、`memories_and_rules`、Phase 2 以降のテーブルは含めない。確定済み差分は連番の後続マイグレーションで追加し、適用済みファイルは改名・改変・再採番しない。採番は DB ごとに独立とする。

### 3.2 エンティティ関連図（ER 概要）

```mermaid
erDiagram
  ai_providers ||--o{ ai_provider_models : "offers"
  ai_providers ||--o{ ai_members : "default_provider"
  ai_members ||--o{ project_members : "assigned_to"
  projects ||--o{ project_members : "has_members"
  projects ||--o{ conversations : "has"
  conversations ||--o{ conversations : "threads"
  conversations ||--o{ messages : "contains"
  messages ||--o{ ai_jobs : "triggers"
  ai_members ||--o{ ai_jobs : "executes"
  ai_execution_sessions ||--o{ ai_jobs : "auxiliary_continuity"
  projects ||--o{ tasks : "owns"
  ai_members ||--o{ tasks : "assigned_ai_task"
  projects ||--o{ documents : "has_docs"
  tasks ||--o{ task_document_links : "links"
  documents ||--o{ task_document_links : "linked_by"
  documents ||--o{ document_links : "wikilink"
  ai_members ||--o{ exp_events : "earns"
  ai_jobs ||--o{ approval_requests : "requests"
```

### 3.3 接続別能力マトリクス（`ai_providers` 初期登録データの設計表現）

| `provider_key` | 接続名 | `model` 指定 | `effort` 指定 | `custom_prompt` 指定 | `usage` 取得 | `server_session` 継続 | `file_injection` | `observed_model_only` | UI でのメンバー設定表示 |
|---|---|---|---|---|---|---|---|---|---|
| `gemini_agy` | Gemini (agy) | `1` (対応) | `1` (対応) | `1` (cwd ルール) | `1` (対応) | `1` (`--conversation` 補助) | `1` (対応) | `0` | 全項目編集可＋使用量・残量表示 |
| `chatgpt_plan` | ChatGPT (ラッパー) | `1` (対応) | `1` (対応) | `1` (`--instructions`) | `1` (対応) | `0` (履歴再送) | `0` (本文埋込) | `0` | 全項目編集可＋使用量表示（履歴はアプリ保持と明記） |
| `muse_gadget` | Muse (musegadget) | **`0` (非対応)** | **`0` (非対応)** | **`0` (非対応)** | **`0` (非対応)** | `1` (`--session-id` 補助) | `0` (画像のみ) | **`1`** | モデル/推論/カスタムプロンプト欄を「この接続は非対応」として無効表示、使用量は `—`、観測モデルのみ参考表示 |
| `codex_exec` | Codex (codex exec) | `1` (対応) | `1` (`-c` 指定) | `1` (`AGENTS.md`) | `1` (対応) | `1` (`resume` 補助) | `1` (対応) | `0` | 全項目編集可＋使用量表示 |

> **実効設定の解決ルール**：プロジェクトでメンバーを実行する際、Worker は受付時に `project_members.override_* ?? ai_members.default_*` を評価し、`ai_providers.supports_* == 1` の項目のみを有効値として解決する。解決した設定を `ai_jobs` の `effective_*` と `effective_config_hash` に固定して保存する。`supports_* == 0` の項目は `NULL` として無視し、UI でも「非対応（接続の制約）」と明示する。

### 3.4 D1（`APP_DB`）DDL（全体像）

```sql
-- ============================================================
-- 0. 単一利用者マッピング & RPG プロフィール（Phase 1〜）
-- ============================================================
CREATE TABLE app_users (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  auth_subject_id TEXT NOT NULL UNIQUE,     -- AUTH_DB 側の user.id と紐づけ
  display_name TEXT NOT NULL,
  ui_mode TEXT NOT NULL DEFAULT 'home_rpg', -- 'home_rpg' | 'company_business'
  commander_level INTEGER NOT NULL DEFAULT 1,
  commander_exp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ============================================================
-- 1. AI 接続先・能力定義・モデル一覧（Phase 1〜）
-- ============================================================
CREATE TABLE ai_providers (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  provider_key TEXT NOT NULL UNIQUE,        -- 'gemini_agy' | 'chatgpt_plan' | 'muse_gadget' | 'codex_exec' | custom
  display_name TEXT NOT NULL,
  adapter_type TEXT NOT NULL,               -- 実行役アダプタ識別子
  is_enabled INTEGER NOT NULL DEFAULT 1,    -- 0=無効化（履歴・戦歴は保護）
  -- 接続別能力フラグ（引き継ぎ §2 / 出口判断 B）
  supports_model_selection INTEGER NOT NULL DEFAULT 0,
  supports_effort_selection INTEGER NOT NULL DEFAULT 0,
  supports_custom_prompt INTEGER NOT NULL DEFAULT 0,
  supports_usage_reporting INTEGER NOT NULL DEFAULT 0,
  supports_server_session INTEGER NOT NULL DEFAULT 0,
  supports_file_injection INTEGER NOT NULL DEFAULT 0,
  supports_streaming INTEGER NOT NULL DEFAULT 0,
  observed_model_only INTEGER NOT NULL DEFAULT 0, -- Muse のように選択不可・観測のみ
  capabilities_meta_json TEXT,              -- 許容 effort 一覧・履歴再構成上限等の拡張メタ
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ai_provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  model_slug TEXT NOT NULL,                 -- CLI に渡す値
  display_name TEXT NOT NULL,
  allowed_efforts_json TEXT,                -- 例: ["low","medium","high","xhigh"]
  is_default INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(provider_id, model_slug)
);

-- ============================================================
-- 2. AI メンバー名鑑 & プロジェクト配属（Phase 1〜）
-- ============================================================
CREATE TABLE ai_members (
  id TEXT PRIMARY KEY,                      -- UUIDv7（モデル入替しても不変）
  name TEXT NOT NULL,                       -- 呼び名（例: ネオン、カーボン、たわし）
  role_title TEXT NOT NULL DEFAULT '',      -- 肩書きメモ（例: オーケストレーター）
  icon_preset_id TEXT,                      -- Phase 1 はプリセット識別子のみを保持する。未設定は NULL（頭文字アイコン表示）。
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  default_model TEXT,                       -- 接続非対応時は NULL
  default_effort TEXT,                      -- 接続非対応時は NULL
  default_custom_prompt TEXT,               -- 接続非対応時は NULL
  -- RPG 育成ステータス（Phase 1 から裏で自動蓄積、会社モード中も継続）
  rpg_level INTEGER NOT NULL DEFAULT 1,
  rpg_exp INTEGER NOT NULL DEFAULT 0,
  rpg_title TEXT NOT NULL DEFAULT '',       -- 獲得称号
  rpg_frame_tier TEXT NOT NULL DEFAULT 'bronze', -- bronze/silver/gold/epic
  total_active_sec INTEGER NOT NULL DEFAULT 0,
  completed_tasks_count INTEGER NOT NULL DEFAULT 0,
  created_docs_count INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',    -- active | archived
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE project_members (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  member_id TEXT NOT NULL REFERENCES ai_members(id),
  override_model TEXT,                      -- NULL なら member.default_model
  override_effort TEXT,                     -- NULL なら member.default_effort
  override_custom_prompt TEXT,              -- NULL なら member.default_custom_prompt
  project_prompt_append TEXT,               -- プロジェクト固有の追加指示
  is_chair INTEGER NOT NULL DEFAULT 0,      -- 全員相談時の既定議長フラグ
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, member_id)
);

-- ============================================================
-- 3. 会話（メイン会話＋プロジェクト会話＋スレッド）& メッセージ（正本・Phase 1〜）
-- ============================================================
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,                      -- UUIDv7（①会話セッション ID）
  scope_type TEXT NOT NULL,                 -- 'main' | 'project_stream' | 'thread'
  project_id TEXT REFERENCES projects(id),  -- scope_type='main' のとき NULL
  parent_conversation_id TEXT REFERENCES conversations(id), -- スレッド親会話
  root_message_id TEXT,                     -- スレッド分岐元の message.id
  title TEXT NOT NULL DEFAULT '',
  reply_count INTEGER NOT NULL DEFAULT 0,
  -- 重要2対応: 会話内の厳密順序採番カウンタ（D1 採番が正本）
  last_server_seq INTEGER NOT NULL DEFAULT 0, -- メッセージ確定順の単調連番（一覧・差分同期カーソル）
  last_turn_seq INTEGER NOT NULL DEFAULT 0,   -- ユーザー投稿ターン順の単調連番（claim順序・履歴境界）
  last_message_at TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_conversations_project ON conversations(project_id, scope_type, last_message_at DESC);
CREATE INDEX idx_conversations_root_msg ON conversations(root_message_id);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,                      -- クライアント採番 message_id (UUIDv7) = 冪等キー
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  project_id TEXT REFERENCES projects(id),  -- プロジェクト内全返信一覧の高速検索用
  -- 重要2対応: サーバー採番順序
  server_seq INTEGER NOT NULL,              -- 会話内確定連番（UNIQUE(conversation_id, server_seq)）
  turn_seq INTEGER NOT NULL,                -- 所属する投稿ターン番号（ユーザー投稿とその応答群で同一）
  sender_type TEXT NOT NULL,                -- 'user' | 'ai_member' | 'system'
  sender_member_id TEXT REFERENCES ai_members(id),
  content_md TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'accepted', -- accepted | completed | cancelled | failed
  job_id TEXT,                              -- 応答元または起動トリガとなった ai_jobs.id
  structured_actions_json TEXT,             -- タスク整理提案・ドキュメント生成参照等
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, server_seq)
);
CREATE INDEX idx_messages_conv_seq ON messages(conversation_id, server_seq ASC);
CREATE INDEX idx_messages_conv_turn ON messages(conversation_id, turn_seq ASC, server_seq ASC);
CREATE INDEX idx_messages_proj_time ON messages(project_id, created_at DESC);

-- ============================================================
-- 4. 冪等操作・AI 実行セッション（補助状態）・ジョブ管理（V-2 + 差し止め級対応）
-- ============================================================
CREATE TABLE operations (
  app_user_id TEXT NOT NULL REFERENCES app_users(id),
  operation_id TEXT NOT NULL,               -- クライアント採番の冪等キー（message_id 等）
  command_type TEXT NOT NULL,               -- TEXT NOT NULL（CHECK 制約なし）
  request_fingerprint TEXT NOT NULL,        -- 入力ハッシュ（同ID異内容 → 409 検知）
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_user_id, operation_id)
);

-- 差し止め級対応: 接続側の継続 ID は「再利用可能な補助状態」として管理する
CREATE TABLE ai_execution_sessions (
  id TEXT PRIMARY KEY,                      -- UUIDv7（②AI 実行セッション行 ID）
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  member_id TEXT NOT NULL REFERENCES ai_members(id),
  project_id TEXT REFERENCES projects(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  provider_session_id TEXT,                 -- agy: conversation_id / codex: thread_id / muse: uuid / chatgpt: NULL
  session_mode TEXT NOT NULL,               -- 'server_managed_aux' | 'client_history_replay'
  -- 継続可能性と汚染管理（D1 バッチでジョブ確定と原子的に更新）
  continuity_state TEXT NOT NULL DEFAULT 'clean', -- 'clean' | 'dirty_uncommitted' | 'expired' | 'unresumable' | 'closed'
  invalidated_reason TEXT,                  -- 'lease_expired_before_commit' | 'cancelled' | 'local_state_missing' | 'config_changed' 等
  synced_history_fingerprint TEXT,          -- 実際に渡した履歴・入力・確定応答の順序付き履歴指紋（SHA-256、再利用照合キー；未対応接続は NULL）
  synced_through_turn_seq INTEGER NOT NULL DEFAULT 0,   -- 参考・診断用：最後に確定したターン番号（再利用判定には単独使用しない）
  synced_through_server_seq INTEGER NOT NULL DEFAULT 0, -- 参考・診断用：最後に確定したメッセージ server_seq（再利用判定には単独使用しない）
  last_committed_job_id TEXT,               -- 最後にこの継続先を確定させた ai_jobs.id
  in_flight_job_id TEXT,                    -- 現在この継続先を仮押さえ中の ai_jobs.id（NULL なら未使用）
  in_flight_generation INTEGER,             -- 仮押さえ中の attempt_generation
  effective_config_hash TEXT NOT NULL,      -- モデル・推論・カスタムプロンプト・資料前提のハッシュ
  runtime_env_id TEXT,                      -- ローカル状態依存接続の実行環境識別子（VM 移設検知用）
  -- 実行メタデータ（非対応項目はすべて NULL）
  requested_model TEXT,
  requested_effort TEXT,
  actual_model TEXT,                        -- サーバー報告の実使用モデル（取得不可時は NULL）
  actual_effort TEXT,                       -- サーバー報告の実使用 effort（取得不可時は NULL）
  observed_model TEXT,                      -- Muse 等の読み取り専用観測モデル
  committed_turn_count INTEGER NOT NULL DEFAULT 0, -- アプリ側で確定したターン数
  provider_reported_turns INTEGER,          -- 接続側が報告したターン数（取得不可時は NULL）
  usage_input_tokens INTEGER,
  usage_output_tokens INTEGER,
  usage_thinking_tokens INTEGER,
  usage_cache_read_tokens INTEGER,
  usage_total_tokens INTEGER,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_exec_sessions_reuse ON ai_execution_sessions(
  conversation_id, member_id, continuity_state, synced_history_fingerprint, last_used_at DESC
);
CREATE INDEX idx_exec_sessions_inflight ON ai_execution_sessions(in_flight_job_id);

CREATE TABLE ai_jobs (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  message_id TEXT NOT NULL REFERENCES messages(id),
  project_id TEXT REFERENCES projects(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  -- 重要2対応: 会話順序・同時指名グループ・履歴境界および先行履歴指紋の固定
  turn_group_id TEXT NOT NULL,              -- 同一ユーザー投稿から生じたジョブ群の識別子（= message_id）
  turn_seq INTEGER NOT NULL,                -- 投稿の turn_seq（先行ターン未終端の間は claim 不可）
  history_cutoff_turn_seq INTEGER,          -- 初回 claim 時に固定する参照履歴の turn_seq 境界
  history_cutoff_server_seq INTEGER,        -- 初回 claim 時に固定する参照履歴の統一採録条件（history_eligible）を満たす最大 server_seq
  base_history_fingerprint TEXT,            -- 初回 claim 時に固定する、今回投稿を除いた D1 採録履歴の順序付き履歴指紋（SHA-256）
  -- 受付時に固定する実行対象・実効設定スナップショット
  target_member_id TEXT NOT NULL REFERENCES ai_members(id),
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  effective_model TEXT,                     -- 受付時解決済み（接続非対応時は NULL）
  effective_effort TEXT,                    -- 受付時解決済み（接続非対応時は NULL）
  effective_custom_prompt TEXT,             -- 受付時解決済み（接続非対応時は NULL）
  effective_config_hash TEXT NOT NULL,      -- 継続セッション整合チェック用ハッシュ
  -- 継続セッション計画・実績
  execution_session_id TEXT REFERENCES ai_execution_sessions(id),
  session_recovery_mode TEXT NOT NULL DEFAULT 'pending', -- pending | reuse_provider_session | fresh_initial | fresh_with_history | client_history_replay | unresumable
  job_type TEXT NOT NULL,                   -- 'chat_reply' | 'task_organize' | 'doc_draft' | 'council_turn' | 'external_action'
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | running | handoff | waiting_approval | manual_review | unresumable | completed | failed | cancelled
  retry_policy TEXT NOT NULL DEFAULT 'at_least_once', -- 'at_least_once' | 'manual_review_on_unknown'
  -- V-2 原子的 Claim & 世代管理
  lease_token TEXT,
  attempt_generation INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_expires_at TEXT,
  claimed_by_runner_id TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  -- バトンパス & 時間管理（議場ボード／タイムライン用）
  baton_source_type TEXT NOT NULL DEFAULT 'user_instruction', -- user_instruction | user_approval | ai_handoff | routine
  baton_source_member_id TEXT REFERENCES ai_members(id),
  baton_source_job_id TEXT REFERENCES ai_jobs(id),
  baton_hop_count INTEGER NOT NULL DEFAULT 0,
  baton_max_hops INTEGER NOT NULL DEFAULT 5,
  estimated_sec INTEGER,
  started_at TEXT,
  ended_at TEXT,
  actual_sec INTEGER,
  -- 結果保存の冪等性（V-2 + 重要1）
  result_id TEXT UNIQUE,
  result_payload_hash TEXT,
  result_message_id TEXT REFERENCES messages(id),
  -- 当該実行の実測使用量（非対応項目は NULL）
  usage_input_tokens INTEGER,
  usage_output_tokens INTEGER,
  usage_thinking_tokens INTEGER,
  usage_total_tokens INTEGER,
  error_code TEXT,                          -- 'SESSION_UNRESUMABLE' 等
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_ai_jobs_claim ON ai_jobs(status, lease_expires_at, turn_seq ASC, created_at ASC);
CREATE INDEX idx_ai_jobs_conv_order ON ai_jobs(conversation_id, turn_seq ASC, status);
CREATE INDEX idx_ai_jobs_project_board ON ai_jobs(project_id, target_member_id, status, updated_at DESC);
CREATE INDEX idx_ai_jobs_message ON ai_jobs(message_id);

-- ============================================================
-- 5. タスク（清志の日付別タスク一覧＋AI タスク：Phase 1〜）
-- ============================================================
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  owner_type TEXT NOT NULL,                 -- 'user'（清志のタスクシュート） | 'ai_member'（AI担当タスク）
  owner_member_id TEXT REFERENCES ai_members(id), -- owner_type='ai_member' のとき必須
  project_id TEXT REFERENCES projects(id),  -- NULL 可（プロジェクト未所属の日常タスク）
  title TEXT NOT NULL,
  description_md TEXT NOT NULL DEFAULT '',
  scheduled_date TEXT,                      -- 'YYYY-MM-DD'（日付別タスク一覧のキー）
  sort_order REAL NOT NULL DEFAULT 0,       -- 並び替え用（分数インデックス／整数再採番）
  status TEXT NOT NULL DEFAULT 'todo',      -- todo | in_progress | done | deferred | cancelled
  source_type TEXT NOT NULL DEFAULT 'user_manual', -- user_manual | ai_organized_approved | ai_delegated
  estimated_sec INTEGER,
  started_at TEXT,
  ended_at TEXT,
  actual_sec INTEGER,
  linked_conversation_id TEXT REFERENCES conversations(id),
  linked_job_id TEXT REFERENCES ai_jobs(id),
  revision INTEGER NOT NULL DEFAULT 1,      -- 楽観ロック（taskchute-platform 同型）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tasks_user_date ON tasks(owner_type, scheduled_date, sort_order ASC);
CREATE INDEX idx_tasks_project ON tasks(project_id, status, updated_at DESC);

-- ============================================================
-- D-1: タスク整理
-- 以下の2テーブルは初回マイグレーションには含めず、後続マイグレーション 0002_task_organization.sql で作成する。
-- ============================================================
CREATE TABLE task_list_versions (
  owner_type TEXT,
  scheduled_date TEXT,
  version INTEGER,
  PRIMARY KEY (owner_type, scheduled_date)
);

CREATE TABLE task_organization_applied_items (
  proposal_message_id TEXT,
  item_key TEXT,
  operation_id TEXT,
  result_json TEXT,
  applied_at TEXT,
  PRIMARY KEY (proposal_message_id, item_key)
);

-- ============================================================
-- 6. ドキュメント／ノート & タスク双方向リンク（Phase 1〜、R2 は Phase 2〜）
-- ============================================================
CREATE TABLE documents (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  project_id TEXT REFERENCES projects(id),  -- NULL 可（standalone、taskchute-platform 互換）
  doc_kind TEXT NOT NULL DEFAULT 'project_note', -- standalone | project_primary | project_note | ai_artifact
  title TEXT NOT NULL,
  content_md TEXT NOT NULL DEFAULT '',
  -- 作成者・正本種別の明示（必須要件 §2.3-5）
  author_type TEXT NOT NULL,                -- 'user' | 'ai_member'
  author_member_id TEXT REFERENCES ai_members(id),
  author_model_snapshot TEXT,               -- 作成当時の実使用モデル（取得不可時は NULL）
  author_effort_snapshot TEXT,
  doc_status TEXT NOT NULL DEFAULT 'draft', -- canonical（清志承認済み正本）| draft | proposal | minutes | archived
  base_document_id TEXT REFERENCES documents(id), -- AI による正本への改訂案の元ドキュメント
  base_document_revision INTEGER,           -- AI 改訂案の起案時に読んだ元正本の revision（NULL 可）。承認時に現行の元正本の revision と照合する。
  -- 初回マイグレーションから DEFAULT 0 とし、既存行の初期化規則は置かない。新規作成時はアプリからも 0 を明示する。
  is_pinned_context INTEGER NOT NULL DEFAULT 0, -- プロジェクトメンバー AI の自動参照対象
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_documents_project ON documents(project_id, doc_status, updated_at DESC);

CREATE TABLE task_document_links (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL DEFAULT 'manual', -- manual | ai_generated | inline_wikilink
  created_by_type TEXT NOT NULL DEFAULT 'user', -- user | ai_member
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, document_id)
);
CREATE INDEX idx_task_doc_links_doc ON task_document_links(document_id, created_at DESC);

CREATE TABLE document_links (
  source_document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_document_id, target_document_id)
);
CREATE INDEX idx_doc_links_target ON document_links(target_document_id);

-- Phase 2 向け R2 添付メタデータ & 無料枠超過強制防止カウンタ
CREATE TABLE media_assets (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  document_id TEXT REFERENCES documents(id),
  message_id TEXT REFERENCES messages(id),
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  author_type TEXT NOT NULL,
  author_member_id TEXT REFERENCES ai_members(id),
  created_at TEXT NOT NULL
);

CREATE TABLE r2_usage_counters (
  month_key TEXT PRIMARY KEY,               -- 'YYYY-MM'
  stored_bytes INTEGER NOT NULL DEFAULT 0,  -- 強制ブロック上限例: 8GB (無料枠10GBに対し余裕)
  class_a_ops INTEGER NOT NULL DEFAULT 0,   -- 強制ブロック上限例: 500,000 (無料枠100万の50%)
  class_b_ops INTEGER NOT NULL DEFAULT 0,   -- 強制ブロック上限例: 5,000,000 (無料枠1000万の50%)
  updated_at TEXT NOT NULL
);

-- ============================================================
-- 7. RPG 経験値・記憶／ルール・承認・ルーチン・運用可観測性（Phase 1〜3）
-- ============================================================
CREATE TABLE exp_events (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,                -- 'ai_member' | 'user'
  target_id TEXT NOT NULL,                  -- ai_members.id または app_users.id
  event_type TEXT NOT NULL,                 -- job_completed | task_completed | doc_created | handoff | approval_granted
  exp_delta INTEGER NOT NULL,
  source_ref_type TEXT NOT NULL,            -- ai_job | task | document | approval
  source_ref_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(target_type, target_id, event_type, source_ref_id) -- 二重加算防止
);

CREATE TABLE memories_and_rules (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,                 -- 'global' | 'project' | 'member'
  scope_id TEXT,                            -- NULL (global) / project_id / member_id
  category TEXT NOT NULL,                   -- 'rule' | 'memory' | 'glossary'
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY,                      -- Phase 2〜3（外部変更・正本昇格・危険操作）
  project_id TEXT REFERENCES projects(id),
  job_id TEXT REFERENCES ai_jobs(id),
  action_type TEXT NOT NULL,                -- 'gmail_send' | 'calendar_write' | 'doc_promote_canonical' | 'device_op'
  preview_summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,               -- 承認確定時の内容改ざん防止
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected | executed | manual_review | expired
  decided_at TEXT,
  executed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

注記（D-5b、2026-12-07 本人決定）：承認機能の本格導入に先行し、Phase 1 から既存の承認経路の記録構造に承認時刻と承認メッセージへの参照を残す。過去分の欠損は許容しない。`approval_requests` は Phase 2〜3 で導入し、Phase 1 には前倒ししない。

CREATE TABLE routines (
  id TEXT PRIMARY KEY,                      -- Phase 3（定期実行定義）
  project_id TEXT REFERENCES projects(id),
  target_member_id TEXT NOT NULL REFERENCES ai_members(id),
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  prompt_template TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  last_slot_key TEXT,                       -- 二重発火防止キー
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE fcm_devices (
  id TEXT PRIMARY KEY,                      -- Phase 2（Android 通知）
  app_user_id TEXT NOT NULL REFERENCES app_users(id),
  fcm_token TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- ============================================================
-- D-3: runner_heartbeats
-- 初回マイグレーションには含めず、後続マイグレーション 0004_runner_heartbeats.sql で作成する。
-- アイドル時の定期報告と UI のオンライン判定までを Phase 1 の受入条件とする。
-- ============================================================
CREATE TABLE runner_heartbeats (
  runner_id TEXT PRIMARY KEY,
  host_label TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  ws_connected INTEGER NOT NULL DEFAULT 0,
  active_jobs_count INTEGER NOT NULL DEFAULT 0,
  provider_health_json TEXT,                -- 4接続の稼働・残量サマリ（値のみ、秘密なし）
  last_heartbeat_at TEXT NOT NULL
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL,                 -- 'user' | 'runner' | 'worker' | 'watchdog'
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  trace_id TEXT,                            -- message_id / job_id 等
  summary_json TEXT NOT NULL,               -- マスク済みメタデータのみ（秘密禁止）
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_logs_time ON audit_logs(created_at DESC);
```

### 3.5 AI による「タスク羅列 → 整理 → 今日のタスクシュート反映」のデータフロー（Phase 1）
1. 清志がメイン会話またはプロジェクト会話でタスクを羅列し、「タスク整理して」と投稿すると、`messages` と `ai_jobs (job_type='task_organize')` が原子的に作成される。
2. AI メンバーは、対象プロジェクトおよび指定日の既存 `tasks`（`owner_type='user'`）を読み込み、構造化 JSON（`add_user_tasks` / `reorder_user_tasks` / `delegate_ai_tasks` / `link_documents`）を応答メッセージ（`messages.structured_actions_json`）として返す。
3. UI はチャット内に**整理案カード**を表示する。清志が「今日のタスク一覧へ反映（一括／項目選択）」を押すか、即時反映を明示的に指示すると、`POST /api/v1/tasks/apply-organization` を実行し、`tasks` テーブルと `task_document_links` に書き込む。書き込み先の記述は、`ai_jobs` の状態更新、`task_list_versions`、`task_organization_applied_items`、`operations` を含む機能別設計 B2 §5 の列挙で読み替える。この API は `operation_id` によって冪等性を確保する。保存済み提案 ID や一覧版の競合検査など、API 契約の詳細は機能別設計に記載する。
4. 清志が明示的に指示していない AI の処理で承認待ちのもの（`approval_requests` や `ai_jobs.status='waiting_approval'`）は、別テーブル・別ビューに留まり、清志の `tasks (owner_type='user')` には一切書き込まれない。

---

## 4. 秘密情報の置き場一覧（役割文書 §10 v2.4 準拠）

役割文書 §10（2026-12-07 v2.4）に基づき、秘密情報の保管場所は **① GitHub Secrets**、**② ローカルの環境変数／制限付き状態ファイル（実行役 VM 等）**、**③ 実行時のシークレット置き場（Cloudflare Workers Secrets 等）** の 3 区分とする。**開発（ステージング）と本番は必ず分離する。** 秘密の値そのものはリポジトリ・ファイル・チャット・依頼文に一切書かない。

| # | 秘密情報（キー名例） | 経路・用途 | 置き場（開発／本番を分離） | 参照主体 | ローテーション・保護方針 |
|---|---|---|---|---|---|
| 1 | `BETTER_AUTH_SECRET`（またはセッション署名鍵） | 経路①：クライアント⇔Worker セッション署名・CSRF 保護 | **Cloudflare Workers Secrets**（staging / prod 別値）<br>ローカル開発は `.dev.vars`（`.gitignore` 済） | Worker | 単独ローテーション可。誤コミット時は即無効化・再発行。 |
| 2 | `RUNNER_AUTH_TOKEN`（旧・新 2 世代許容可） | 経路②：Worker⇔実行役 VM のアプリ層 Bearer 認証 | **Cloudflare Workers Secrets**（検証側）＋ **実行役 VM の環境変数 / 権限 `600` 設定ファイル**（提示側） | Worker / Runner | 経路①と完全分離。2世代許容（`RUNNER_AUTH_TOKEN_NEXT`）で無停止ローテーション。CLI 子プロセスへ継承禁止。 |
| 3 | `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | 経路②：Cloudflare Access サービストークン（VM 外周認証） | **実行役 VM の環境変数 / 権限 `600` ファイル**（Worker 側へは置かない。Access 側で検証） | Runner | 経路②の多層防御。`cloudflare-token-permission-template.md` 準拠で作成・失効管理。CLI 子プロセスへ継承禁止。 |
| 4 | `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` *(Phase 3)* | 経路③：Worker⇔Google（Calendar/Gmail/Drive）OAuth | **Cloudflare Workers Secrets**（staging / prod 別） | Worker のみ | **実行役 VM・AI CLI には一切渡さない**（要件 §2.2(C)）。 |
| 5 | `TOKEN_ENCRYPTION_KEY` *(Phase 3)* | 経路③：D1 に保存する Google OAuth Refresh/Access Token の AES-GCM 暗号化鍵 | **Cloudflare Workers Secrets** | Worker のみ | 鍵バージョン管理付きでローテーション可能にする。VM 非公開。 |
| 6 | `FCM_PROJECT_ID` / `FCM_CLIENT_EMAIL` / `FCM_PRIVATE_KEY` *(Phase 2)* | 経路④：Worker→FCM HTTP v1 プッシュ通知署名 | **Cloudflare Workers Secrets** | Worker のみ | サービスアカウント鍵は FCM 送信最小権限のみ。VM 非公開。 |
| 7 | `CLOUDFLARE_API_TOKEN`（ステージング／本番デプロイ用） | 経路⑥：Wrangler 配備・D1 マイグレーション | **GitHub Secrets**（Environment ごとに分離） | GitHub Actions（手動承認トリガーでデプロイ） | `cloudflare-token-permission-template.md` §D に従いコード配備＋マイグレーションのみに限定。Access/WAF 権限を混ぜない。 |
| 8 | AI 接続 4 経路の認証プロファイル（`agy` OAuth、`chatgpt_plan` トークン、`musegadget` ソケット／状態、`codex` `~/.codex/`） | 経路⑤：実行役 VM ⇔ 各 AI サービス | **実行役 VM のローカル保護ディレクトリ（権限 `600`/`700`）** | Runner 配下の各 CLI のみ | **GitHub / Cloudflare 側へは一切置かない。** `chatgpt_plan` は `flock` による単一書き手更新を強制。移設時は安全な手動移行手順（runbook）で再配置または再認証。 |
| 9 | `WATCHDOG_WAKE_TOKEN`（必要な場合） | 運用監視：見張りフックから報告チャネルへの wake 通知 | **実行役 VM のランタイム環境変数 / 保護設定** | Watchdog のみ | 正常ログへ出力禁止。 |

> **禁止事項と漏洩・誤コミット時の対応**：
> - 秘密の値をコード、Markdown、`wrangler.toml`/`wrangler.jsonc`、Issue、PR、AI 依頼文、ログへ絶対に書かない。
> - D1 のバックアップやステージング環境へ本番の認証データ（`AUTH_DB` や暗号化済み Google トークン）を持ち込まない。
> - 漏洩・誤コミットが起きた場合は即座に対象の秘密を無効化（ローテーション）し、Git 履歴の扱いを本人に相談する（役割文書 §10）。

---

## 5. 決定事項（2026-12-07 本人決定）

以下の13件は、2026-12-07に本人の決定で確定した。#3 は白紙相談と2案の試作を経た本人の個別判断であり、決め手は柔軟性だった。ほかの12件は、リスクを確認したうえで本人が推奨どおりに一括承認した。

### 5.1 認証方式と公開 URL（ドメイン）の組み合わせ（経路①・②）

認証には `taskchute-platform` と同型の Better Auth を採用し、`AUTH_DB` を分離し、セルフサインアップを無効にして、Cookie セッションを使用する。公開 URL には、追加費用なしで利用できる既存の独自ドメインのサブドメインを使用する。

既存の独自ドメインを追加費用なしで利用できない場合は、Cloudflare の無料 `*.workers.dev` で開始する。その場合は、想定する Cloudflare Access の保護範囲、Service Token、WSS Upgrade、CPU 枠、および未保護のプレビュー URL を含む未保護経路の遮断を実 URL で事前に確認する。

Cookie、Origin/CSRF、Access の保護範囲、WSS Upgrade の成立条件は、認証方式と公開ホストの組み合わせで扱う。`noindex` は公開制御に使用しない。

### 5.2 PC デスクトップアプリの形態（Phase 1〜2）

Phase 1 は、単一のコードベースによるインストール可能な Web アプリ（PWA）とする。PC のアプリ一覧から起動でき、独立ウィンドウで利用できる。端末操作ノードとの連携が必要になった段階で、Web UI の中核を維持したまま Tauri v2 を追加する。

### 5.3 フロントエンド UI ヘッドレス基盤

shadcn/ui 方式（Radix UI ＋ shadcn/ui レシピ）を採用する。UI ヘッドレス基盤は1つに限定し、依存関係を経由した二重化も禁止する。

### 5.4 Service Worker による完全オフライン起動（A-1b）

Phase 1 では Service Worker を導入せず、V-2 のブラウザ実測で確認済みの IndexedDB Outbox のみを使用する。完全オフライン状態からの新規タブ起動と、アプリを閉じた後の自動送信は、Phase 1 の保証範囲に含めない。Phase 2 の PWA・モバイル機能強化時に Service Worker を導入する。

### 5.5 UI 側のリアルタイム更新方式

Phase 1 は適応型ポーリングを採用し、タブが表示中で、かつ実行中のジョブがある間だけ短間隔でポーリングする。タブが非表示の間はポーリングを停止し、表示に復帰したときはカーソルを使って差分を取得する。Workers へのリクエストは、無料枠の 100,000 req/day に余裕をもって収める。

DO への接続は VM からの1本に限定し、V-1 で実測した無料枠消費の前提を維持する。Phase 2 では、需要に応じて UI への DO WebSocket Hibernation の統合を検討する。

### 5.6 実行役（Runner）の実装言語

Runner は TypeScript／Node.js（22 以上）で実装する。Workers およびフロントエンドと、`packages/shared` の型と Zod スキーマを直接共有する。現行 VM では Node.js v24 の動作を実証済みである。

### 5.7 継続セッションの再利用条件と再開不能時の扱い

D1 の確定済み会話を正本とし、初回試行であること、順序付き履歴指紋が一致すること、設定が一致すること、ローカル前提が確認できることのすべてを満たす場合（`clean`）に限り、継続 ID を再利用する。履歴指紋を照合できない接続では、継続 ID の再利用を無効にする。

セッションの汚染が疑われる場合や移設時は、新規セッションを作成し、D1 の確定履歴から会話を再構成する。安全に再構成できない場合は、黙って続行せず、`SESSION_UNRESUMABLE`（再開不能）で停止する。

### 5.8 本番デプロイ用 Cloudflare API トークンの運用場所

本番デプロイには GitHub Actions を使用する。Cloudflare API トークンは `cloudflare-token-permission-template.md` §D に定める最小権限とし、GitHub Secrets に格納する。デプロイは人間による手動起動・承認をトリガーとし、対象のコミット SHA と配備記録を自動で紐づける。

GitHub の無料枠で非公開リポジトリを運用する場合、別人による承認を強制できないことがあるため、別人による承認の強制と本人による手動起動を区別して確認する。

### 5.9 R2 有効化（決済手段登録・超過課金リスク）の扱い

Phase 1 はテキストノートとタスクリンクで要件を満たし、R2 は使用せず、Markdown テキストのみを D1 に保存する。R2 の有効化には決済手段の登録が必要であり、無料枠を超過すると自動で従量課金される。

Phase 2 の着工前に、R2 の有効化と、保存量と月間操作回数の分離管理・予約・孤児照合を含むハードブロック設計について、改めて本人の承認を得る。

### 5.10 実行役の常時起動移設先（将来の有料要素になり得る点）

当面は、現行 Muse VM と5秒見張りの標準構成で無料運用する。入れ替え時の空白は約20〜24秒であり、欠落0件と自動復旧は V-1 で確認済みである。移設可能な構成とし、実運用で支障が出た場合に限り、移設を別途検討する。

### 5.11 Phase 1 でのドラッグ＆ドロップ導入範囲

Phase 1 では、日付別タスク一覧に限り、ハンドルをつかんでドラッグする並べ替えを導入する。ドラッグ操作には必ず代替操作を用意し、この一覧では上下移動ボタンを使用する。日付別タスク一覧には、`basic-design-note-drag-2026-12-05.md` に基づく5点作法を適用する。議場ボードは閲覧を中心とし、操作にはメニューを使用する。

### 5.12 `taskchute-platform` との `AUTH_DB` 境界（Phase 1 時点）

Phase 1 では `taskchute-platform` とスキーマ設計のみを揃え、本アプリ専用の `AUTH_DB` と `APP_DB` を独立して立ち上げる。既存本番環境には影響を与えず、既存側の `npm audit` や孤立データの整理とは切り離す。

スキーマの一致だけでは SSO は成立しない。Phase 4 で認証主体の対応付けとデータ移行による統合を行い、SSO の扱いも同フェーズの統合計画に含める。

### 5.13 Phase 1 の途中本文（ストリーミング・中断時）の保証範囲

Phase 1 で保存・表示を保証するのは、完成本文と、正常な手動中断処理で回収できた途中本文に限る。実行中は不確定プログレスと経過時間を表示する。

逐次ストリーミング表示と VM 停止後の途中本文保持は Phase 1 の保証範囲に含めず、Phase 2 で扱う。Phase 2 の部分スナップショットおよび WebSocket による拡張には、実運用での待ち時間の体感を反映する。

---

## 6. 次工程で定める事項

- **工程(5) 機能別設計**
  - ジョブ状態遷移表で、停止・期限切れ・WebSocket（WS）切断時の終端、取消（`queued` の即時取消を含む）、期限切れスイープ、`manual_review` のスイープ起動主体、および claim の 204 と 409 の使い分けを定める。Runner の補完ポール仕様には、WS 切断中の継続を含める。
  - タスク整理 API 契約で、保存済み提案 ID と日付別一覧版に基づく条件付き反映と競合検査を定める。日付別一覧版のテーブル・列と、項目ごとの二重反映を防止する反映済み記録を定める。
  - Outbox の処理主体の分離、複数タブ間の調停、429 応答および IndexedDB（IDB）失敗時の扱いを定める。途中本文の保存・取得契約を定める。
  - セキュリティ境界とアダプタ起動契約で、CLI に渡す資料と権限の分離、ルールファイルの非混入、環境変数・秘密の非継承を定める。不要なツールが拒否されることを実機で確認する。Markdown サニタイズでは生 HTML を無効にする。
  - 認証詳細設計で、Better Auth の運用条件、CSRF・Origin の検証、長寿命 WS の再認証、未保護の別ホスト・プレビュー経路の遮断を定める。認証方式と公開 URL の組み合わせは実 URL で検証し、未保護経路の遮断をテストする。
  - 単一利用者認可ミドルウェアの仕様で、別アカウントの拒否を定める。この認可境界は、Phase 4 の認証主体の対応付けおよびデータ移行とは区別する。
  - 無料枠の予算管理として、D1 の実行計画を計測し、未認証の失敗を記録しないよう監査ログの記録対象を絞り込む。
  - 時刻形式の統一、`scheduled_date` のタイムゾーンと日付切替規則、`sort_order` のタイブレークと再採番条件を定める。
  - 接続能力表の生成元を一元化し、観測モデルと指定値を区別する。`is_pinned_context` の既定値は機能別設計 B6 で `0` と確定し、本書 §3.4 に反映済みである。
  - 初回 DDL では Phase 1 対象テーブルのみを作成し、Phase 2 以降のテーブルはマイグレーションを分離する。
- **工程(5) 運用・見張り詳細設計／runbook**
  - 移設対象と VM 交換をまたいで保持する状態を分離し、見張りロック解放後の起動予約を定める。永続領域の実在と 4 接続の移設条件を確認し、Runner の移設可否と 4 経路それぞれの利用可否を分けて検証する。
  - Linux 依存箇所（`/proc`・`flock`・シグナル）と移設手順を明記する。
- **工程(5) テスト観点・受入条件**
  - 製品版の正本化前受入ゲート 5 ケースを定める。
  - 受入条件表では、タスク一覧、AI 整理、ノート⇔タスクリンクを独立した行に分ける。ノート⇔タスクリンクの受入条件には双方向操作を含める。
- **工程(6) UI・画面設計**
  - ドラッグの 5 点仕様と、各画面の異常状態を定める。
- **Phase 2 承認資料**
  - R2 の保存量と操作回数の予算を分け、保存容量の上限を強制する設計を定める。
- **製品版の正本化前の要件トレース確認**
  - 要件 v0.6 正本と照合し、PC 導入、オフライン起動、途中本文、ドラッグ、即時反映、受入条件表の行分離、ノート⇔タスクリンクの双方向操作を確認する。
- **実装時のテスト観点（工程(5)）**
  - `agy`・`musegadget`・`codex exec` の 3 経路それぞれで、AI 応答取得後かつ D1 確定前の停止を再現する。再 claim 時に旧継続 ID を再利用せず、新規セッションと確定履歴を使って安全に収束することを確認する。
