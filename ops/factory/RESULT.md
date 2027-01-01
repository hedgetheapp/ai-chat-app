# 工場からのカード登録 実装結果

`task/factory-board-cards-post-20270102`（起点 `d5c794f8`）の作業ツリーに新規 4 ファイルを追加。既存の `ops/watchdog/` と同様、運用機能ごとに Python スクリプト、unittest、README をまとめられる `ops/factory/` を選んだ。

| 新規ファイル | 役割 |
| --- | --- |
| `ops/factory/post_board_card.py` | 1 件分の JSON を検証・整形し、Bearer 認証付きで登録。dry-run、応答判定、再試行を実装 |
| `ops/factory/test_post_board_card.py` | ローカル HTTP スタブとソケットを使えない場合のフェイクによる unittest |
| `ops/factory/README.md` | VM② の finish-job.py からの呼び出し例、前提、引数、入力、終了コード、再送条件 |
| `ops/factory/RESULT.md` | 本報告と後続作業 |

受け側と shared の変更は不要。package.json、pnpm-lock.yaml、リポジトリ外のファイルは変更していない。コミット、push、PR 作成は未実施。

## 検証

リポジトリ直下で Python 3.12.3 を使用。

```sh
python3 -B -m unittest discover -s ops/factory -v
```

**16 件すべて合格。検証方式はフェイク。** この環境では 127.0.0.1 への bind 前のソケット作成が `PermissionError` で拒否された。代わりにメモリ上のソケットから、標準の `http.client` が生成したリクエストを同じ `BaseHTTPRequestHandler` に渡した。本番とステージングのホスト選択は HTTPS 接続をモックして確認した。外部への POST は行っていない。

- POST パス、Authorization、JSON の 9 項目と選択肢の形、許可する 3 verdict、201 と 200 の受領情報を確認。
- FIX_IMPL、未知の verdict、不正入力、トークン欠落・空値でリクエスト 0 件。プロセス環境変数の優先、標準出力・標準エラーへの値の混入防止も確認。テストには実行時生成のダミーのみを使用。
- 400、401、409 の終了コードと診断を区別し、各 1 回で停止。切断、503、200 の順で同じ本文を 3 回送信。5xx 継続時は 3 回で打ち切る。待機処理はモックで 1 秒、2 秒の指定を確認。
- 別途、クローン内の一時ディレクトリから CLI を別プロセスで起動し、dry-run（0）、トークン欠落（3）、FIX_IMPL（2）の 3 ケースも合格。

## §4 と受け側の照合

提示された発注パック §4 原文、[登録ルート](../../apps/worker/src/factory-ingest/routes.ts)、[shared スキーマ](../../packages/shared/src/factory-evidence.ts) を確認した。

- §4 の `title` は登録スキーマに存在せず、受け側は `task_id` をケース名に使う。送信側では `title` とサーバー採番の `case_id` を除外する。
- §4 の `decision_options` は `id` と `label`。受け側は非空の `label` と `description` を持つ 2 件、または null を受け付ける。両形式の入力に対応するため、説明が省略された場合のみ `id` の文字列を `description` に移す実装とした。`id` キーは送らない。説明文を使う場合は初回から指定する。登録後に同じキーで説明文を変更すると 409 になる。
- §4 の SHA は省略例。実際には 40 桁または 64 桁の完全な 16 進値が必要。shared の `round` 既定値は登録ルートでは外されるため、正整数を必ず渡す。
- 受け側は SHA を小文字化し、任意の 3 項目の省略を null に統一する。重複キーは `(task_id, head_sha, round)`。要約と選択肢の順序も比較される。409 は人手確認とし、自動で上書きしない。FIX_IMPL は受け側で 200 の無登録応答になるため、送信前に拒否し、成功判定でも `registered: true` と両 ID を必須にした。

## 司令塔への申し送り

1. VM② の `~/factory/.env` への実トークン配置は未実施。ファイルの新規作成も行っていない。送信時は同名の環境変数が空でもファイルより優先されるため、意図しない上書きに注意する。
2. **ステージング実走はトークン配置待ち。** 作業クローン内の `apps/worker/` にステージング用ローカル設定ファイルは見当たらず、クローン外の VM② の配置状況は未確認。配置確認後に `--base-url https://stg.hedgetheapp.dev` を明示し、検証用の新規登録と同一内容の再送で両 ID が一致することを確認する。本番には未送信。
3. 別ラインの審査後、VM② の `~/factory/finish-job.py` から台帳記録後に対象 verdict のみを呼び出す配線を行う。[README](README.md) の終了コードに従い、受領 ID の記録、未確認時の同一内容再送、409 の人手確認を接続する。
