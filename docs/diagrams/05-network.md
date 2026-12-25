# 05 ネットワーク接続図（現行）

- 正本：この文書（mermaid）。PNG は生成物であり正本ではない
- 時点：2026-12-26 時点の本番現行
- 根拠：実コード（dev-repo、main `72b34b5`）と実記録の照合。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-network-jobs.md`（図05の節）。事実収集は `8daab8b` で行い、`72b34b5` との差分は Web outbox sender の wakePending 追加のみで、本図の内容に影響しないことを差分で確認した
- 推測・未確認にはその旨を明記した

## 接続図

```mermaid
flowchart TB
    User["利用者ブラウザ（Web SPA）"]

    subgraph CF["Cloudflare"]
        Access["Cloudflare Access（prod のみ）<br/>全体用アプリ：ブラウザ＋VM からの経路、セッション 720時間<br/>/mcp 専用アプリ：receiver 用、24時間"]
        Worker["Worker: ai-chat-app-worker-prod／-staging<br/>（この図で描く辺は prod のもの）"]
        Hub["Durable Object: RunnerHub（単一）<br/>WS 通知は job_wakeup／job_cancel の2種のみ<br/>全接続へ broadcast・永続化なし・再送なし"]
        APPDB[("D1: APP_DB／AUTH_DB<br/>ジョブ・会話の正本は D1（通知は正本ではない）")]
        Cron["Worker Cron（毎分）<br/>lease sweep"]
        Worker --- Hub
        Worker --- APPDB
        Cron -.-> Worker
    end

    subgraph VM1["Muse 側 VM 1台目"]
        Proxy["access-proxy（127.0.0.1:18080）<br/>Access 資格情報を付与し prod Worker へ TLS 中継<br/>HTTP も WebSocket upgrade も通す"]
        Runner["本番 Runner<br/>WS 常時接続＋claim ポーリング（保険）"]
        Adapters["席アダプタ子プロセス<br/>Gemini=agy／Codex／ちゃっぴー=chatgpt_plan.py"]
        Receiver["たわし席 receiver（receiver.py）"]
        HookProd["フック muse-seat-prod-watch（60秒）"]
        HookGrant["フック muse-seat-grant-sync（300秒）"]
        Egress["VM の外向きプロキシ<br/>VM の直接の外向き接続はこれ経由のみ"]
        Runner --- Adapters
        HookProd -.pending 照会.-> Receiver
        HookGrant -.付与の不足分を本番 APP_DB のみに冪等に追加（D1 query API）.-> APPDB
    end

    VM2["2台目 VM（ほうじちゃ）<br/>本番 Runner としては未稼働・実験のみ"]

    Ext["外部 AI サービス<br/>ChatGPT／Gemini／Codex の各接続先"]

    User -->|"HTTPS のみ（WS は無い）<br/>会話 sync 1秒→2秒／board 5秒／Runner 状態 30秒"| Access --> Worker
    Runner <-->|"WS 常時接続（E6／E7）<br/>proxy が RunnerHub まで中継する論理接続<br/>＋ claim・報告は HTTP"| Proxy
    Receiver -->|"MCP over HTTP（/mcp）<br/>呼び出しは起こされた時のみ"| Proxy
    Proxy --> Egress
    Egress -->|"Runner 等の prod 経路：Access 全体用アプリ経由"| Access
    Egress -->|"receiver の /mcp：Access 専用アプリ経由"| Access
    Access --> Worker
    Adapters -->|"各 CLI 自身の HTTPS（Worker 経由ではない）"| Egress --> Ext
```

- 2台目 VM は本番未接続で、1台目の出口への経路も確定していないため、図では辺を持たない独立ノードとして置く（実験のみ）

## 読み方・要点

- **WebSocket が実在するのは1か所だけ**：Runner⇔Worker（RunnerHub）。目的はジョブ着信の即時 wakeup と取消の即時通知で、本文・結果は WS では運ばない（claim 以降はすべて HTTP＋D1 が正本）。ブラウザ⇔Worker 間に WebSocket は無い
- Runner の prod 実経路は自 VM の access-proxy 経由（`WORKER_URL=http://127.0.0.1:18080`）。proxy が Access 資格情報を付与し、Access の全体用アプリを通って固定先の prod Worker へ中継する。receiver の `/mcp` は全体用とは別の専用 Access アプリを通る。prod Worker 宛ての VM 経路は Access を迂回しない。WS 最大接続時間は prod env で1か月（コード既定は24時間）
- WS が落ちても claim ポーリング（本番10秒、コード既定60秒）が保険として残り、切断時は指数バックオフ（1秒→2倍→上限60秒）で再接続し、開通時に即時 claim する
- たわし席は Runner を通らない。検知はフックの60秒ポーリング、実行は起こされた受け手が receiver 経由で `/mcp` を呼ぶ形（詳細は `01-overview.md`／`04-auth-connections.md`）
- staging は Access の外にあり、receiver の staging 設定は直接接続（transport=direct）

## ポーリングが残っている場所（現行の一覧）

| 場所 | 周期 | 備考 |
|---|---|---|
| ブラウザ：会話 sync | 活動直後1秒（20秒間）→2秒 | 自分の投稿の ack 後は30秒間の継続安全弁。作業中ジョブが残る間も継続 |
| ブラウザ：掲示板（board） | 5秒 | |
| ブラウザ：Runner 状態表示 | 30秒 | 相対時刻の刻み表示は15秒で別系統 |
| Runner：claim ポーリング（保険） | 本番10秒（env）／コード既定60秒 | 起動時と WS 接続確立時にも即時 claim |
| たわし席：pending 検知フック | 60秒 | 平常時はスクリプト判定のみで LLM を起こさない |
| grant-sync フック | 300秒 | 付与の不足だけを冪等に追加。削除・自動復活はしない |
| Worker Cron：lease sweep | 毎分 | ポーリングではなく scheduled 駆動（図06参照） |

- ブラウザ内の outbox 表示側の読み直し（IndexedDB ローカル、5秒）はネットワーク辺ではない。送信自体は投入直後の `sender.wake()` が本線で、wake の取りこぼし対策（wakePending）まで実装済み

## プッシュ化の現状（未実装の将来案は現行図に混ぜない）

- P-2（たわし席 wake のプッシュ化）：設計レビュー中（2026-12-26 時点で第6回の結果待ち）。席専用ハブ・接続役は現行コードに存在しない
- P-1（Web 画面への状態 push）：未着手。P-2 の型が通ってから着手する順序
- したがって現行図の WS は Runner 経路だけに描く

## 注記（推測・未確認）

- ［未確認］staging の Runner 本体が access-proxy を使うか直接か（receiver の staging 設定は direct だが、Runner 本体の staging 起動実物は未照合）。本図では staging の Runner 経路を断定していない
- ［未確認］ジョブ heartbeat の送信間隔（コード既定15秒）の本番 env 上書きの有無。サーバー側 lease は claim／heartbeat のたびに60秒先へ延長される（図06参照）
- ［未確認］席 CLI（agy／codex／chatgpt_plan.py）が VM の外向きプロキシを読む実装詳細。「外向きプロキシを通る」以上の細部は描かない
- ［未確認］Worker の scheduled ハンドラに lease sweep 以外の処理が含まれるか（sweep の存在のみ確認）
- architecture.md §2.2 は Runner が Worker へ直接つなぐ形で書かれているが、現行 prod は access-proxy 経由が実形（本図が現行）。§2.2 の claim ポーリング「既定60秒」もコード既定としては正しいが、本番は env で10秒
