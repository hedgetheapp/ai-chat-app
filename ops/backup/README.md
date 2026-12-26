# T-29: APP_DB の論理バックアップ

対象は固定名の staging / prod APP_DB と、app 0001〜0008＋0011〜0022 の33テーブル・許可列だけです。AUTH_DB、任意DB名、一括exportは使いません。`ai_jobs.lease_token` と `ai_execution_sessions.provider_session_id` は抽出・比較の SQL が `NULL AS` を返すため、識別子の値は読みません。復元後の照合は非NULL件数だけを取得します。`mcp_claim_requests` は内容除外で、スキーマ（DDL照合）だけを対象とし、内容の取得・件数取得・平文保存をしません（manifest には固定の空形＋ `content_excluded` マーカーだけが残ります）。`ai_jobs.claim_request_hash` と `ai_jobs.failure_diagnostic` は `lease_token` と同様に採取時からNULLです。

Node v24、追加依存なし。`node:sqlite` は同梱の正本APP DDLからメモリDBを作成し復元計画を照合するためだけに使用します。Wrangler 4.171.1 は固定です。実DBの操作は調整役が [runbook](../../docs/runbook.md) と承認を確認した別工程で行ってください。

| 操作 | 構文例（本ジョブで実DBには未実行） |
|---|---|
| 新規採取 | `node ops/backup/d1-backup.mjs extract --env staging --label manual --store <私用保管先>` |
| Drive 保存の再開 | `node ops/backup/d1-backup.mjs upload --backup <未完了世代>` |
| オフライン検証 | `node ops/backup/d1-backup.mjs verify --backup <世代>` |
| 復元（止血後） | `node ops/backup/d1-backup.mjs restore --backup <同環境の投入元> --env staging --pre-backup-label before-restore` |
| staging実演で直前の新規採取だけを省く | `restore --backup <投入元> --env staging --skip-pre-backup --pre-backup <別の検証済み世代> --reason <台帳理由ID>` |
| 内容比較のみ | `audit --backup <同環境世代> --env staging --mode content` |
| 復元後の安全化を含む照合 | `audit --backup <同環境世代> --env staging --mode post-restore` |
| 世代整理の事前確認 | `prune --env staging --keep-days 30 --dry-run` |
| ローカル合成試験 | `node --test ops/backup/d1-backup.test.mjs` |

## 保全・照合・停止

- 保存先はGoogle Driveの99_backup（固定フォルダID `1iGHQRmUASxKcTEFQMT_ZI6eXVKchjIi4`）。ローカル検証後、世代ごとのUUIDを `.incomplete` に同期してから、同じUUIDを `description` に設定した `<env>--<世代名>` フォルダを作る。各ファイルも送信前に名前・サイズと送信予定を記録する。
- `upload --backup` は同一世代を再検証する。作成を試みた世代では、固定親の同名フォルダが1件で、親・名前・UUID・記録済みのIDが一致する場合だけ続行する。作成応答でIDを得られなかった場合も、この照合でIDを確定できる。応答不明の項目は再照会のみ。未反映・重複・不一致・旧形式（v1）のJSONマーカーは再送せず、VM複製と印を残して非ゼロで停止し、手動照合する。照合後に送れるのは未着手分だけ。
- 最終一覧で `data.sql` と `manifest.json` の名前・サイズ・IDを照合してから印を外す。未完了世代は `verify`・`restore` に使わない。印の除去後に同期が失敗した場合はDrive一式確認済みでも非ゼロで、印が既にない場合がある。再送せず両側の実物を照合する。旧方式で印のない世代はDrive配置済みを意味せず、`upload` の対象外。
- 直近分はVMにも残す。VM側の既定の保管先は `~/workspace/ai-chat-app/d1-backups/<env>`。ディレクトリは本人所有の0700、ファイルは0600。`data.sql` は平文の業務データです（16進表記は暗号化ではない）。git・PR・通知・監査添付に入れないでください。自由記述に貼られた任意の秘密を機械判定できるとは限りません。
- `verify` は版・固定APP DDLによる制約、許可列、件数、内容指紋、参照整合を確認します。復元前は、投入元と別の検証済み保全に対し、それぞれ同じ復元計画・80 KiBの単文上限・安全化を正本DDLで模擬適用します。直前保全を自動作成しても、その内容に戻せない行があれば対象は削除しません。実演例外も同環境の別世代、照合済み全量、台帳理由IDが必須です。
- 対象DBは `sqlite_schema` の固定テーブル・索引DDLと `table_xinfo` を正本app 0001〜0008＋0011〜0022から作った形と照合します。部分ユニーク索引は `lesson_references` の2本だけを許可リストで宣言し、それ以外の明示ユニーク索引は従来どおり拒否します。0008 の `idx_mcp_connections_secret_next` は非ユニークの部分索引なので宣言対象外で、正本DDL全文との照合で固定します。0011 の3本のトリガも同梱 SQL から作った DDL 全文との照合対象です。生成列、追加CHECK、正本と異なるDDLを確認不能として拒否します。整形やSQLite版でDDLテキストが変わっていても、同値を推測せず拒否します。
- `content` の成功は内容比較だけで、旧識別子・状態の安全性は未確認。`post-restore` は旧識別子2列の非NULL件数、期待する安全化遷移、他の状態・全行の完全一致と参照整合を確認します。どちらも自動解除しません。復元途中の不応答は再送せず未確定票を保持し、監査成功後のローカル終端失敗も別文言で保持します。終端が耐久・読戻し済みとなった場合だけ開始票を履歴へ移し、既存票は消しません。その履歴移動の未確認はリモートの反映不明と区別します。
- VM側のpruneの保持目安は30日。Drive側の世代整理は別工程で、このCLIはDriveの削除を行わない。期限超過した確認済みの同環境世代だけ、`--execute` 明示時に整理します。リモート複数クエリ間の時点一貫性は保証しないため、復元工程は事前にWriterを止めたことを別記録してください。指定の `--command` 方式では、書込み中の業務SQLが子プロセス引数を通ります。プロセス引数を保存・転送する環境では実行しないでください。標準出力と通常の結果には業務SQLや値を出しません。

## prodの本人承認の照合（実運用の設定は別工程）

`--approval-ref <ID>` はURL・任意パスではなく、保護領域 `/etc/ai-chat-app/t29-restore` の `<ID>.json` を指す英数字・`_`・`-` の短い識別子です。固定領域や公開鍵をCLI引数・環境変数から差し替えません。運用開始の本人承認後、管理側がT-32の正式なAPP DB名・実ID・アカウント対応を独立照合し、root所有の保護領域に固定設定を置くことが前提です。設定・照合不能なら本番復元は停止します。導入時の照合、設定作成、署名鍵の操作はこのジョブで行っていません。

- `authority.json` は `version:1`、`database_name`、`database_id`、`account_id`、`public_key_pem`（本人承認用Ed25519公開鍵）を持ちます。本番復元のDDL・保全・削除・投入・安全化・事後監査は、固定Accountの `d1 list --json` で毎回、固定APP名が同じ実IDを1件だけ指すことを確認し、接続先をその `database_id` を持つ明示バインドで指定します。既存Wrangler設定による名前解決に委ねず、照合できなければSQLを追加発行しません。実CLIとの互換性・実Accountとの照合は別工程です。
- `<ID>.json` の `statement` は `version:1` / `operation:"t29-prod-restore-v1"` / `ref` / `env:"prod"` / `database_name` / `database_id` / `account_id` / `data_sha256` / `scope_sha256` / `approved_at` / `expires_at`。世代・範囲の指紋は `verify` の `sha256` と `restore_scope_sha256`。`signature` は本人が別途承認して固定した `statement` の Ed25519署名（`JSON.stringify(statement, null, 2)`＋末尾LF、署名はbase64url）。単に参照文字列があるだけでは開始しません。承認記録の指紋、対象、範囲、期限、使用済み証拠を開始票から追跡できます。
- 直前に同じ記録を再照合。開始票と承認使用票を公開・同期し、開始票を読み戻した後、固定Accountの照合を経た最初の破壊文の発行直前に期限も再確認します。期限切れなら破壊書込みゼロのまま作成済みの票を保持します。使用済み承認は使い回さず、未知のリモート応答やローカル終端未確定では再実行しません。運用側は解除を別に承認します。
