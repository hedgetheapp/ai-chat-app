# 01 全体構成図（現行）

- 正本：この文書（mermaid）。PNG は生成物であり正本ではない
- 時点：2026-12-25 時点の本番現行。本番デプロイは同日夜も更新中のため、版の数値は書かず日付で固定する
- 根拠：実コード（dev-repo）と案件記録の照合。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-overview-flow.md`（watchdog の周期・復旧実績の数値は `facts-redundancy.md` §1-1・§4-3）
- 推測・未確認にはその旨を明記した

## 構成図

```mermaid
flowchart TB
    User["利用者（ブラウザ）"]

    subgraph CF["Cloudflare"]
        Access["Cloudflare Access<br/>未認証は 302 で関門へ"]
        Worker["Worker: ai-chat-app-worker-prod<br/>画面配信（Static Assets）＋ API ＋ /mcp"]
        Hub["Durable Object: RunnerHub<br/>WS で job_wakeup を即時 broadcast"]
        APPDB[("D1: APP_DB<br/>会話・ジョブ・メンバー・接続・付与")]
        AUTHDB[("D1: AUTH_DB<br/>利用者認証")]
        Worker --- Hub
        Worker --- APPDB
        Worker --- AUTHDB
    end

    subgraph VM1["Muse 側 VM 1台目（現行の実行系）"]
        Proxy["access-proxy<br/>127.0.0.1:18080<br/>Access 資格情報を付けて Worker へ中継"]
        Runner["本番 Runner<br/>start-prod-runner.sh が起動・管理"]
        Gemini["Gemini 席アダプタ<br/>agy（ACP 形が本線・注記参照）"]
        Codex["Codex 席アダプタ<br/>（app-server 形が本線・注記参照）"]
        Chappy["ちゃっぴー席アダプタ<br/>chatgpt_plan ヘルパーを子プロセス起動"]
        Watchdog["watchdog（intake-15c2）<br/>フック prod-runner-watch が30秒ポール<br/>条件を満たす boot 不一致では復旧を試行"]
        Receiver["たわし席 receiver（receiver.py）<br/>台帳つき MCP クライアント"]
        MuseBody["Muse 本体（たわし席の受け手）"]
        HookProd["フック muse-seat-prod-watch<br/>60秒ポーリングで pending を照会"]
        HookGrant["フック muse-seat-grant-sync<br/>300秒ポーリング。付与の不足を冪等に追加"]
        Runner --- Gemini
        Runner --- Codex
        Runner --- Chappy
        Watchdog -.見張り・条件つきで復旧を試行.-> Runner
        HookProd -.pending 照会.-> Receiver
        HookProd -.pending があれば起こす.-> MuseBody
        MuseBody -->|"receiver.py 経由で claim・started・complete"| Receiver
        HookGrant -.付与の不足分を追加.-> APPDB
    end

    subgraph Ext["外部 AI サービス"]
        AgySvc["Antigravity（Gemini）"]
        ChatGPTSvc["ChatGPT"]
        CodexSvc["ChatGPT（Codex）"]
    end

    User --> Access --> Worker
    Runner <-->|"WS＋HTTP（claim／started／complete）"| Proxy
    Receiver -->|"読み口・書き口 /mcp"| Proxy
    Proxy <--> Worker
    Gemini --> AgySvc
    Chappy --> ChatGPTSvc
    Codex --> CodexSvc
```

## 読み方・要点

- 画面（Web）は Worker の Static Assets として配信される SPA。投稿はまず端末内の outbox（IndexedDB）に入り、そこから Worker へ送られる（流れの詳細は `03-message-flow.md`）
- 実行の主経路は Runner。Gemini／Codex／ちゃっぴーの3席は Runner が claim したジョブを各アダプタで実行する
- **たわし席だけは Runner を通らない**。たわし席宛てのジョブは Runner に claim されず queued に残り、フック（60秒ポーリング）が receiver.py の pending 照会で検知し、pending があれば受け手（Muse 本体）を起こす。起きた Muse 本体が receiver.py 経由で `/mcp` の書き口を使い claim→started→complete する（実測済み）
- Worker への接続は、Runner も receiver も VM 内の access-proxy（127.0.0.1:18080）を経由する。access-proxy が Cloudflare Access のサービス認証を付ける
- watchdog は Runner 群の生存・鮮度・boot 一致を見張り、条件を満たす boot 不一致では復旧を試みる（2026-12-25 は7回成功。JST 暦日、recovery.log の集計）。片側だけ旧 boot 票が残るような判定不能の場合は自動操作せず、試行予算の上限に達した場合はラッチして手動復旧が必要になる
- 認証・接続・期限の詳細は `04-auth-connections.md`、冗長化の現状と未決定は `02-redundancy.md`

## 注記（推測・未確認）

- ［推測］Gemini 席の本番有効アダプタ形（ACP／旧形の2実装がある）と Codex 席の本番有効アダプタ形（app-server／exec の2実装がある）は、切替フラグの実在を直接確認していない。記録上は ACP／app-server の使用実績があるため本線として描いた
- ［未確認］dev-repo の `ops/watchdog`（5秒ポーリング仕様）と本番の見張り（intake-15c2）の同一性。本図の見張りは本番実物の intake-15c2 で描いた
- Runner のコードには旧来の MuseGadgetAdapter も存在するが、現行のたわし席は上記の MCP 経路であり、本線には含めていない（別経路の旧実装と推測）
