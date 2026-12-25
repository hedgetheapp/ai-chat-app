# 10 配備フロー図（現行）

- 正本：この文書（mermaid＋表）。PNG は生成物であり正本ではない
- 時点：2026-12-26 時点の現行の実形（2026-12-24〜25 の配備記録で照合）
- 根拠：CI の実ファイル、配備の実施記録、runbook。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-process-deploy-screens.md`（図10の節）
- 推測・未確認にはその旨を明記した

## 流れ図

```mermaid
flowchart TB
    Dev["作業ツリーで実装<br/>案件ごとの worktree／チェックアウト"]
    PR["PR 作成（GitHub）"]
    Gate{"レビュー関門<br/>ちゃっぴー正式レビュー承認（図09）"}
    CI{"CI（GitHub Actions、ci.yml）<br/>単一ジョブ verify：Lint → Typecheck → Test → Build"}
    Merge["main へマージ<br/>マージコミットを工程記録に残す"]
    StMig["ステージング migration（ある場合）<br/>wrangler d1 migrations apply --env staging --remote<br/>APP_DB／AUTH_DB 別々に、Worker 配備の前"]
    StDeploy["ステージング配備（手動）<br/>wrangler deploy --env staging<br/>Version を記録"]
    StCheck{"ステージング確認<br/>/health 200／バンドルの目印／実画面確認<br/>見本がある画面は見本との並置照合／migration の読み戻し"}
    ProdPre{"本番向け事前確認<br/>リモート実体の各対象 DB について、未適用が想定の番号だけかを確認<br/>（migrations list --env prod は確認の断片で、実行用全文ではない）"}
    Backup["T-29 バックアップ<br/>変更・移行の直前に採取（日次とは別）<br/>対象は APP_DB の固定31テーブル・許可列のみ<br/>AUTH_DB・秘密・暗号化済み Google トークンは対象外"]
    ProdMig["本番 migration（ある場合）<br/>wrangler d1 migrations apply --env prod --remote<br/>適用後に読み戻し"]
    ProdDeploy["本番配備（手動 wrangler）<br/>マージ済み main からビルドし<br/>1Password ファイルレス経路の認証で deploy --env prod"]
    VerRec["確定と記録<br/>deployments で新 Version が 100% を実測<br/>新 Version と戻し先（直前に 100% だった旧 Version）を<br/>工程記録と wave6-progress へ記録"]
    ProdCheck{"本番確認<br/>未認証で / ・/health が 302（Access の関門維持）<br/>認証経路で /health 200／サインイン 200／Runner healthy／対象機能の実測"}
    Done["完了（報告）"]

    Dev --> PR --> Gate -->|承認| CI
    Gate -->|差し戻し| Dev
    CI -->|合格| Merge
    CI -->|不合格| Dev
    Merge --> StMig --> StDeploy --> StCheck
    StCheck -->|問題あり| Dev
    StCheck -->|合格| ProdPre
    ProdPre -->|想定外あり| Dev
    ProdPre -->|想定どおり| Backup --> ProdMig --> ProdDeploy --> VerRec --> ProdCheck
    ProdCheck -->|合格| Done
    ProdCheck -->|問題あり| Rollback["戻し：コード側は前 Version への切り戻しが前提（実行手順の正本は未確認）<br/>データはこれだけでは戻らない<br/>データ復元は T-29 の対象範囲のみ。対象外・未確認の扱いは『ロールバックの形』参照"]
```

## 読み方・要点

- **本番配備の主経路は手動 wrangler**。GitHub Actions の `deploy.yml` は雛形（workflow_dispatch＋Environment 承認）として存在するが、2026-12-24〜25 の実際の本番配備はすべて「マージ済み main のチェックアウトから手動で `wrangler deploy --env prod`」であり、deploy.yml の実行記録は確認した範囲で見当たらない。本図は実形を主経路として描く
- migration の適用は CI の中にも deploy の中にも無く、配備担当が手動で **Worker 配備の前** に行う（ステージング・本番とも）。APP_DB（app 0001〜0022、0009・0010 は欠番）と AUTH_DB（auth 0001〜0003）は分離して適用する
- 本番承認ゲートは現行では存在しない：2026-12-25 の本人指示で AI チャットアプリ開発の本番反映は承認不要（レビュー関門・検証・読み戻しは維持）。architecture.md §1.2 と runbook §1 の「人間承認必須」は旧記述
- 本番は Cloudflare Access 保護のため実画面を直接見られない場合がある。その場合は同一ビルドのステージング配信バンドル確認で代替し、工程記録に明記する（実例あり）
- T-29 バックアップ：対象は APP_DB の固定31テーブルと許可列のみ（AUTH_DB・秘密・暗号化済み Google トークンは対象外）。保存先は Google Drive の固定フォルダ＋直近分は VM。採取・自己検証・Drive 側の照合が済んで初めて保存完了
- CI の4段階（Lint → Typecheck → Test → Build）は検証部分の要約で、その前に checkout・pnpm・Node 24・固定 lockfile での依存導入がある。起動は PR と main への push で、同一 ref の実行中はキャンセルされる（レビュー承認が CI の起動条件という意味ではない）

## ロールバックの形

- 戻し先は「配備直前に 100% だった旧 Version」を毎回、新 Version と対で記録するのが現行の型
- コード側は前 Version への切り戻しが前提だが、**実行コマンドや手順を定めた正本は見当たらず、実際に切り戻した実施例も確認した記録の範囲では無い**［未確認］
- migration を含む配備の戻しは別問題：データは Worker Version の切り戻しでは戻らない。復元手順（runbook §7）が適用されるのは T-29 の対象範囲内（APP_DB の固定31テーブル・許可列）のデータだけ。AUTH_DB・除外列（秘密・暗号化済み Google トークン）は T-29 の対象外で、その他のデータの復元可否は今回の資料からは確定しない。0017〜0022 の変更データと T-29 の対応は未確認（注記参照）

## 注記（推測・未確認・食い違い）

- ［食い違い］deploy.yml と architecture.md §1.2 は「GitHub Actions で本番デプロイ」の形だが、実形は手動 wrangler（上記）。deploy.yml を今後使うのか手動経路を正本化するのかは未決定
- ［食い違い］runbook §2 の適用版表記（APP 0001〜0005 等）は同梱時点の値で古い。現行は実ファイルで app 0022／auth 0003 まで
- ［未確認］T-29 バックアップ CLI の要求範囲（APP 0001〜0008＋0011〜0016 と runbook にある）と現行 migration 0022 までの対応（0017〜0022 が採取範囲に入っているか）
- ［未確認］本番 Version の履歴の単一台帳は無い（各案件の工程記録と wave6-progress.md の併用が実形）
- 認証・接続の詳細は `04-auth-connections.md`、レビュー関門の定義は `09-dev-process.md`
