# Watchdog（見張り標準形）

## 用途と配置

`ops/watchdog/watchdog.py` は、実行役（`apps/runner`）の監視、見張りによる起動の直列化、ハングからの自動復旧、サーキットブレーカーを担う。Runner と同じ Linux VM 上に配置し、Runner の `/proc` を参照でき、Runner に `SIGTERM` を送れるユーザーで実行する。Python 3.8 以上と Bash が必要。基本設計は `docs/architecture.md` §0・§1.2 を参照。

Runner と見張りには同じ状態ディレクトリを設定する。起動コマンドは監視対象となる Runner を起動し、その Runner が identity と heartbeat を書くようにする。

## 環境変数

| 変数 | 既定値 | 意味 |
| --- | --- | --- |
| `WATCHDOG_STATE_DIR` | 必須 | Runner と見張りが状態を共有する永続ディレクトリ。更新を伴うコマンドは、存在しなければ作成する。 |
| `WATCHDOG_RUNNER_START_CMD` | 未設定 | Runner を起動する `bash -c` 用の文字列。未設定時は起動が無効になり、起動は行わず試行数も加算しない（`status` で状態を確認できる）。 |
| `WATCHDOG_WAKE_CMD` | 未設定 | 重要通知を送る `bash -c` 用の文字列。`WAKE_ID` と `WAKE_KIND` が渡される。終了コード `0` を受理とし、10 秒以内に受理されなければ保留を維持する。未設定時も保留を維持する。 |
| `WATCHDOG_STALE_SEC` | `180` | heartbeat が健全とみなされる経過秒数の上限。 |
| `WATCHDOG_BREAKER_WINDOW_SEC` | `600` | 起動試行を数える時間窓（秒）。 |
| `WATCHDOG_BREAKER_MAX_ATTEMPTS` | `4` | 時間窓内に許す起動試行数。次の起動が必要になった時点で上限に達していればブレーカーが作動する。 |
| `WATCHDOG_PROGRESS_WAIT_SEC` | `30` | 起動後に heartbeat の前進を待つ最大秒数。 |
| `WATCHDOG_STOP_CONFIRM_SEC` | `10` | `SIGTERM` 後に元のプロセスの消滅を待つ最大秒数。 |
| `WATCHDOG_START_GRACE_SEC` | `120` | 起動コマンド実行後に進捗未確認（`pending_start`）のまま重複起動を抑止する猶予秒数。 |

通知・監視に使うトークンなどの秘密値はリポジトリにコミットせず、実行役 VM の環境変数または保護された設定ファイルで管理する。

## 状態ファイルと VM 交換

以下はすべて `WATCHDOG_STATE_DIR` 配下に置く。VM 交換後も同じ永続領域を使用する。

| ファイル | 内容と交換時の扱い |
| --- | --- |
| `runner.identity.json` | Runner が起動時に書くプロセス識別情報。ファイルは領域に残る。現在のブート ID との不一致で旧ブートのプロセスを退役扱いにする。 |
| `runner.heartbeat.json` | Runner が 2〜5 秒ごとに原子的に更新する稼働情報。交換時の値は新しい Runner による前進の比較に使える。 |
| `watchdog.lock` | 見張りの多重実行を防ぐ `flock` の対象。ファイルは残り、ロックの保持はプロセスの終了とともに解ける。稼働中は削除や置換をしない。 |
| `watchdog.breaker.json` | 起動試行、作動中のブレーカー、未受理通知キュー（`pending_wakes`）、送信済み通知履歴（`sent_wakes`、直近 16 件）、起動中印（`pending_start`）、手動解除履歴。形式は `version: 2`（`version: 1` は非互換エラーとし、移行は行わない）。交換後も保持する。 |
| `watchdog.start-reservation.json` | 起動予約と比較基準。交換後も保持し、起動を確認したときに消し込む。 |
| `runner.out.log` | 起動コマンドと、その出力先を引き継いだ Runner の標準出力・標準エラーの追記先。永続領域にあるため交換後も残る。 |

## ポールの動作

引数なしで起動すると、排他ロックを取得して 1 回だけ監視する。ロックが使用中なら終了コード `0` で終了する。正常なポールは標準出力に何も書かない。

1. ブート ID、PID、`/proc/<pid>/stat` の状態・開始時刻を照合し、Runner を「生存（alive）」「不在（absent）」「判定不能（unknown）」の 3 状態に分類する。identity ファイルの読み取り異常・JSON 破損・必須項目欠落やカーネルのブート ID 取得不能は判定不能とし、停止も新規起動も行わず未受理通知の送信だけを試みる。ゾンビプロセス（状態 `Z`）は不在として扱う。生存中の Runner が確認できた場合は `pending_start` を消し込み、heartbeat の `ts` で鮮度を判定する（`ts` を取得できない場合は更新時刻、heartbeat 自体がなければ identity の `started_at` を使い、それもなければ鮮度切れとして扱う）。
2. 生存中で鮮度切れの場合は、停止の前に起動可否（ブレーカー作動中・時間窓内の試行数上限・`WATCHDOG_RUNNER_START_CMD` 未設定）を確認する。起動不可なら既存プロセスを停止せず、必要に応じてブレーカー作動・通知キュー投入と送信を行って終了する。起動可能なら対象を再照合して `SIGTERM` を送り、0.2 秒間隔で消滅（ゾンビ化を含む）を確認する。再照合が判定不能または消滅未確認なら起動を見送り、対象プロセスに固有の安定 ID（`stop-unconfirmed:<boot_id>:<pid>:<proc_start_ticks>`）で重要通知をキューへ投入して送信を試みる。Linux の pidfd を使用できる場合は、シグナル送信にも使用する。
3. Runner が不在、または停止確認に成功した場合は、ブレーカー作動・`pending_start` の鮮度（`WATCHDOG_START_GRACE_SEC` 以内なら先行起動中として重複起動しない。猶予経過後は `pending_start` を消して通常の起動判定へ進む）・時間窓内の試行数・起動コマンドの有無を確認する。起動可能なら、試行（ミリ秒精度の時刻）と `pending_start` を永続化してから起動し、0.5 秒間隔で heartbeat の前進を確認する。前進を確認できたら `pending_start` を消す。前進を確認できなくても試行と `pending_start` は履歴に残る。
4. 起動予約があれば、健全なポールまたは起動後の前進確認で、生存する Runner の `started_at` と heartbeat の `ts` が予約の比較基準より新しいときに消し込む（`ts` が無い場合は mtime では消し込まない）。予約の比較は UTC の秒精度で行う。基準が `null` の項目では有効な時刻が得られれば条件を満たす。
5. `stop_unconfirmed` と `breaker_tripped` は `pending_wakes` キュー（FIFO）に積み、同じ ID が `pending_wakes` または `sent_wakes`（直近 16 件）に存在する場合は重複投入しない。送信時は先頭から順に実行し、成功したものを `sent_wakes` へ移し、失敗またはタイムアウトした時点で止めて残りを保持する。通知の受理直後に VM が停止すると同じ ID が再送され得るため、通知基盤では `WAKE_ID` を重複排除に使う。

## サブコマンド

```bash
python3 ops/watchdog/watchdog.py reserve-start
python3 ops/watchdog/watchdog.py status
python3 ops/watchdog/watchdog.py reset-breaker
```

- `reserve-start` は現在の heartbeat と identity の起動時刻を基準として予約を記録する。既存の予約はそのまま保持する。Runner の起動は通常のポールで行う。
- `status` はブレーカー状態、Runner の生存判定、heartbeat の経過秒、予約の有無を JSON で表示する。経過秒を得られない場合は `null` を返す。ロックを取得しないため、ポールと同時に実行した場合は各項目の読み取り時点が異なることがある。
- `reset-breaker` はブレーカーの作動状態と試行履歴を解除し、解除履歴を 1 件追加する。未受理の重要通知は同じ ID で保持する。

更新系サブコマンドもポールと同じ排他ロックを使う。競合した場合は更新を行わず終了コード `0` を返す。操作後は `status` で反映を確認できる。

### 手動解除

1. `python3 ops/watchdog/watchdog.py status` で `breaker.tripped`、試行履歴、Runner の生存状況を確認する。
2. `runner.out.log` と Runner の状態から起動失敗の原因を確認し、必要な修正を行う。
3. `python3 ops/watchdog/watchdog.py reset-breaker` を実行する。
4. `status` で `breaker.tripped` が `null` になったことを確認する。ロック競合で更新されなかった場合は、実行中のポールが終わってから解除を再試行する。Runner が不在なら、後続のポールで起動判定が再開する。

## 基盤フック

基盤のフックから 5 秒ごとに `python3 ops/watchdog/watchdog.py` を引数なしで起動する。1 回のポールには停止確認（既定で最大 10 秒）、起動後の前進待ち（既定で最大 30 秒）、重要通知コマンドの実行（最大 10 秒）が含まれ得る。フックのタイムアウトはこれらの合計にプロセス起動とファイル I/O の余裕を加えて設定する。ポール間隔より処理が長くなった場合、重複して起動されたポールはロック競合で終了する。
