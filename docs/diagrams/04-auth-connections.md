# 04 認証・接続・期限の地図

- 正本：この文書。PNG は生成物であり正本ではない
- 時点：2026-12-25 時点
- 規約：**秘密の値そのものは書かない**。書くのは方式・置き場・識別子・期限だけ
- 根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-auth.md`。古い土台（architecture.md §4、2026-12-07 時点）から変わった部分は各案件記録が優先する

## 地図

```mermaid
flowchart TB
    subgraph Seats["席の認証（実行役 VM のローカルにだけ置く）"]
        G["Gemini 席：agy の OAuth ログイン<br/>実ホーム ~/.gemini → provider home への種まきは条件付き（provider home が実ホームへの symlink または不存在の時だけ）<br/>起動ごとの実施はファイル検証。検証不合格なら起動停止（fail-closed）"]
        C["Codex 席：ChatGPT ログイン（auth.json）<br/>本番専用 home は本番投入準備時に作った対話側のコピー（0600）<br/>staging 席は失効中・本人の再ログイン待ち"]
        P["ちゃっぴー席：OAuth grant（Sign in with ChatGPT）<br/>tokens.json（0600）。access 約1時間／refresh 30日・回転<br/>2026-12-25 時点：利用上限（App limits）到達で使用不可"]
    end

    subgraph MCP["たわし席の MCP 接続（Worker /mcp、DB にはハッシュのみ保持）"]
        V["読み口 viewer：無期限（expires_at=NULL）<br/>読み取り専用3道具のみ<br/>Bearer は 1Password『Muse』保管庫の項目に保管"]
        A["書き口 actor：期限 2027-03-25T08:01:53Z（90日）<br/>書き込み5道具＋list_events のみ<br/>原値は受け手の write-secret.txt（0600）のみ"]
        GRC["付与の土台（両接続に共通の構造）：接続×プロジェクトの付与行で範囲が決まる"]
        GRP["プロジェクト書込の認可（書き口のみ）：毎回『付与 is_active ∩ 所属 is_active ∩ プロジェクト有効』で引き直す"]
        GRM["main の扱い：接続の include_main で決まる（両接続とも現在 1）<br/>読み取り側は接続と principal の両方の include_main が必要"]
        GRS["不足行の追加：grant-sync フック（300秒）が不足行だけを冪等に追加<br/>無効化・取消済みの既存行は自動復活させない"]
        V --- GRC
        A --- GRC
        A --- GRP
        V --- GRM
        A --- GRM
    end

    subgraph RunnerAuth["Runner→Worker の2層認証"]
        T1["1層目：Cloudflare Access サービストークン（VM ごとに分ける方針）<br/>1台目 ID b84eb450-7586-45eb-92b4-db2873387b39。置き場は VM の制限付き env ファイル（0600 相当）<br/>2台目：発行スクリプトは実在、完了記録は未確認"]
        T2["2層目：RUNNER_AUTH_TOKEN（Worker 内で検証）<br/>全 Runner 共通の1値＋ローテーション用 NEXT<br/>置き場は VM 側の提示側＋Worker 側の検証側（Workers Secrets）。ローテーションは両側の差し替えが要る"]
        AP["access-proxy が1層目を付与し、Runner が2層目を提示する。片方だけでは繋がらない"]
        T1 --- AP
        T2 --- AP
    end

    subgraph UserAuth["利用者のログイン"]
        M["メール＋パスワード（Better Auth、AUTH_DB）"]
        S["Google SSO：本番適用済み<br/>ただし本番 grant 登録は未実施＝本人の手続き待ち<br/>（登録までは本人の Google サインインは成立しない）<br/>クライアント情報は本番 secret と準備用の制限付きファイルを分けて保管（値は載せない）"]
        BA["ブラウザ向け Access セッション：720時間（1か月）"]
    end

    subgraph Ops["運用系"]
        W["Wrangler OAuth：~/.wrangler<br/>失効時は本人の対話ログインでのみ復旧。T-29 日次バックアップ cron が依存"]
        CF["Cloudflare API トークン：1Password『Muse』保管庫の項目<br/>run_with_cf_token.py 経由でメモリ内だけ渡す<br/>コネクタ登録側の fallback トークンは 2026-12-11 失効済み"]
        GH["GitHub：書き込みヘルパーのトークンは登録済み接続が保持<br/>Cloudflare 配備用資格『ai-chat-app-deploy』は期限なし（保管先：GitHub Environment Secrets）"]
        BK["T-29 バックアップ：行き先は Google Drive の 99_backup フォルダ<br/>保持目安30日。対象は APP_DB のみ（認証データは除外）"]
    end
```

## 接続ごとの要点

### 席
| 席 | 方式 | 置き場 | 失効時の症状 |
|---|---|---|---|
| Gemini | agy の OAuth | 実ホーム `~/.gemini`（新形式は unified トークンが必須）。provider home への種まきは条件付き（provider home が実ホームへの symlink または不存在の時だけ）で、起動ごとに毎回行うのはファイル検証の方。検証に通ることは OAuth の残存有効期間の確認とは別 | 検証不合格で Runner が起動停止し、席のジョブが処理されない |
| Codex（本番） | ChatGPT ログイン | 本番専用 home の `auth.json`（本番投入準備時に作った対話側 `~/.codex` のバイト同一コピー、0600）。2026-12-24 に再ログイン実施 | 対象環境で席のジョブが実行できない |
| Codex（staging） | 同上（別 home） | ― | **失効中**。本人の再ログイン待ち |
| ちゃっぴー | OAuth grant | コネクタの `state/tokens.json`（0600）のみ | 認証切れ＝PROVIDER_AUTH_REQUIRED（本人の再認可が要る）／上限到達＝PROVIDER_RATE_LIMITED（再認可では直らない）を区別する |

### たわし席（MCP）
| 接続 | 資格 | 期限 | 備考 |
|---|---|---|---|
| 読み口 viewer（ID `01a2a757-c0b5-7454-8314-b3c8c52404af`） | 読み取り専用3道具 | 無期限 | status 変更で即時失効は可能。Bearer の置き場は 1Password |
| 書き口 actor（ID `b5859b2d-70cb-472a-9c2b-7db287ba9227`） | 書き込み5道具＋list_events | **2027-03-25T08:01:53Z** | 失効すると claim できずジョブが queued に滞留する。差し替え時は新接続の発行＋write-secret.txt の差し替え＋grant_sync.py の定数（接続 ID）の差し替えが要る |

認可条件は対象で分かれる。プロジェクトへの書き込みは「付与行 is_active ∩ project_members is_active ∩ プロジェクト有効」の積で判定する。main（プロジェクトに属さない会話）は接続の include_main で決まり、読み取り側は接続と principal の両方の include_main が必要で、接続行の値が 1 であることだけでは読み取りの十分条件ではない。grant-sync フックが追加するのは不足行だけで、無効化・取消済みの既存行は自動では復活しない。

### Runner 認証の置き場
| 層 | 置き場 | 備考 |
|---|---|---|
| 1層目 Access サービストークン（1台目） | VM の制限付き env ファイル（設置フォルダ `.scratch/runner-prod.env`、0600 相当。access-proxy が起動時に所有者・権限などを検証し、満たさなければ停止） | 1Password へ入っているかは未確認（確認済みとしては書かない） |
| 1層目（2台目） | 発行スクリプトは実在するが、発行完了の記録は未確認 | ― |
| 2層目 RUNNER_AUTH_TOKEN（共通 Bearer） | VM 側は提示側ファイル（同 env ファイル等）、Worker 側は検証側（Workers Secrets）。次期値 NEXT あり | 片側だけの差し替えではローテーション完了にならない |

### Access アプリの期限の違い（混同しやすい所）
| アプリ | 有効期間・最大接続時間 |
|---|---|
| 本番アプリ全体（ブラウザ向け＋Runner ポリシーを含む） | 720時間（1か月）。2026-12-24 に 24h→720h へ変更済み |
| ／mcp 専用アプリ（読み口用に別途作成） | 24時間のまま（上記変更の対象外） |
| Runner の WebSocket 最大接続時間 | 1か月（2026-12-24 適用済み） |

## 期限一覧（期限があるもの・失効が事故になるもの）

| 対象 | 有効期間・最大接続時間・周期 | 状態 |
|---|---|---|
| たわし席 書き口（actor）接続 | **2027-03-25T08:01:53Z** | 90日。失効前の差し替えが運用項目 |
| たわし席 読み口（viewer）接続 | なし（無期限、expires_at=NULL） | status 変更で即時失効は可能 |
| ちゃっぴー席 アクセストークン | 約1時間（自動 refresh） | ― |
| ちゃっぴー席 リフレッシュトークン | 30日（refresh ごとにローテーション） | 2026-12-25 に refresh 成功を実測。継続性は未確認 |
| ちゃっぴー席 利用上限（App limits）のリセット | **取得不可** | API・エラーからは取れない。確認先は ChatGPT 設定→使用状況→App limits のみ。2026-12-25 時点で上限到達のため席は使用不可 |
| Codex 席（本番）ログイン | 未確認（期限値の記録なし） | 2026-12-24 再ログイン。以後の復旧で維持を実測 |
| Codex 席（staging）ログイン | 失効中 | 本人の再ログイン待ち（本人操作が必要） |
| Gemini（agy）トークン | 未確認（期限値の記録なし） | 不正・欠落時は起動時検証で停止 |
| Runner サービストークン（1台目・2台目） | 未確認（期限値の記録なし） | 1台目の ID は上の図（RunnerAuth）に記載。2台目は発行完了の記録自体が未確認 |
| 本番 Access アプリ session_duration | 720時間（1か月） | セッションの長さであり、資格そのものの期限とは別 |
| ／mcp 専用 Access アプリ session_duration | 24時間 | 同上（セッションの長さ） |
| Runner WebSocket 最大接続時間 | 1か月 | 接続の上限であり、資格の期限とは別 |
| Wrangler OAuth | 未確認（失効時期は事前に分からない形） | 失効時は本人の対話ログインのみが復旧経路。T-29 cron が依存するため、失効中は日次バックアップが認証段階で失敗し世代が未完了のまま残る（fail-safe） |
| CF コネクタ登録トークン（fallback） | 2026-12-11 失効済み | 現行は 1Password 経路。差し替えは本人がダッシュボードで実施 |
| CF API トークン（1Password 項目） | 未確認 | 置き場と経路は確認済み |
| Cloudflare 配備用資格（GitHub Environment Secrets 保管） | 期限なし | GitHub Environment `production` の Secrets |
| GitHub 書き込みヘルパーのトークン | 未確認 | 発行時に選んだリポジトリのみ。現行の選択範囲は未確認。置き場（登録済み接続）は確認済み |
| T-29 バックアップ保持 | 30日目安 | prune／Drive 側の世代整理は別工程で未実施。cron は毎日 04:10 JST |

時計の種類の区別：「資格の期限」（接続・トークン・ログインの失効）、「セッション／接続の上限」（Access の session_duration、Runner WebSocket 最大接続時間）、「利用枠のリセット」（ちゃっぴー席の App limits）、「バックアップ保持」（T-29 の30日目安）は別の時計であり、混同しない。
