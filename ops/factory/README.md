# 工場から AI ボードにカードを登録する

`post_board_card.py` は 1 回につき 1 単位の検収結果を送る。Python 3 標準ライブラリのみを使う。作業ディレクトリに依存しない。

## VM② の finish-job.py から呼ぶとき

ローカル台帳の記録後、最終レビュー通過の `PASS`、`DESIGN_NG`、再試行上限を超えた `ESCALATED` だけを渡す。`FIX_IMPL` の自動差し戻しでは呼ばない。CLI 側でも対象外の verdict を拒否する。

```text
python3 post_board_card.py PAYLOAD.json [--base-url ORIGIN] [--env-file PATH] [--dry-run] [--allow-loopback]
```

- `PAYLOAD.json` は UTF-8 の JSON オブジェクト。認証情報は含めない。
- `--base-url` で選べる実運用の origin は **本番** `https://chat.hedgetheapp.dev`（既定）と **ステージング** `https://stg.hedgetheapp.dev` のみ。ホスト名は完全一致、ポートは省略または 443、パスは空または `/` に限る。ユーザー情報、クエリ、フラグメントは不可。送信先は選択した origin の `/api/v1/factory/board-cards` で、POST 後のリダイレクトは追跡しない。
- `--allow-loopback` を明示した試験モードに限り、HTTP または HTTPS の `127.0.0.1`、`[::1]`、`localhost` も許可する。ポートは省略または 1〜65535 を指定する。**試験モードでは実運用の認証情報を使わず、ダミーだけを使う。** 許可外の origin は接続前に終了コード 2 で拒否する。
- `--env-file` は既定で VM② の `~/factory/.env`。最初の `FACTORY_INGEST_TOKEN` 代入行を読み、Bearer 認証に使う。引用符や `export` は使える。シェル展開は行わない。テスト用に同名のプロセス環境変数があれば優先し、空でもファイルへフォールバックしない。送信時に未設定、空、不正な値なら接続しない。
- `--dry-run` はトークン未配置でも利用できる。入力検証後の送信 JSON だけを標準出力へ出し、通信しない。設定済みのトークンが本文に含まれていれば表示も送信も止める。

`~/factory/.env` には、選択した環境向けに発行されたトークンを設定する。本番には本番用、ステージングにはステージング用を使う。CLI は送信先に応じたトークンの切り替えや発行先の判定を行わない。環境変数や `--env-file` の指定を含め、送信先と認証情報の対応付けは配線・運用側の責任となる。

後続の配線例。呼び出し側が `repo_root` と `payload_path` を絶対パスで渡す。下記はステージング用で、本番運用時は送信先を確認して切り替える。

```python
import json
from pathlib import Path
import subprocess
import sys

cli = Path(repo_root) / "ops" / "factory" / "post_board_card.py"
result = subprocess.run(
    [sys.executable, str(cli), str(payload_path),
     "--base-url", "https://stg.hedgetheapp.dev"],
    capture_output=True, encoding="utf-8", check=False,
)
if result.returncode == 0:
    receipt = json.loads(result.stdout)
    # 台帳に receipt["id"] と receipt["case_id"] を対応付ける。
else:
    # 台帳に受領未確認として残し、終了コードに応じて対処する。
    raise RuntimeError(f"board-cards exit={result.returncode} {result.stderr.strip()}")
```

## 入力と送信形式

| 項目 | 条件 |
| --- | --- |
| `task_id` | 空白を除いて非空、UTF-16 で 240 コード単位以内。内部の ASCII 制御文字と DEL は不可。ケース名にも使われる |
| `head_sha` | 40 桁または 64 桁の完全な 16 進 SHA。送信時に小文字化 |
| `round` | 必須の正整数。省略時の補完なし |
| `pr_number` | 正整数または null |
| `verdict` | `PASS` / `DESIGN_NG` / `ESCALATED` |
| `ci_status` | `green` / `red` / `pending` |
| `summary_lines` | 必須の配列、0〜5 件。各要素は非空の 1 行 |
| `decision_options` | null または 2 件。各要素に非空の `label` と `description` |
| `evidence_ref` | 非空の文字列または null |

null 可の項目は省略時に null を送る。整数の上限は 9007199254740991。`task_id`、要約の各行、`evidence_ref` は前後の空白を除く。要約の順序は保つ。`title`、`case_id` など表にないキーは送らない。

### decision_options の送信契約

送信 JSON の選択肢は **添字 0 が `approve`、添字 1 が `reject`** の固定順とする。各要素は `label` と `description` のみで、行為は配列内の位置で表す。受け側の決定処理では `approve` で `completed`、`reject` で `stopped` になる。

- §4 形式では、2 件とも `id` を付ける。`approve` と `reject` がちょうど 1 件ずつ必要で、入力が逆順なら要素ごと並べ替える。`description` を明示した場合はその文字列を保ち、省略した要素にだけ `id` の文字列を補う。これは互換用の既定値で、人向けの説明と機械 ID を両方保存する仕組みではない。人向けの説明は初回から明示する。
- 受け側形式では、2 件とも `id` を付けず `label` と `description` を指定する。入力位置をそのまま行為に対応させる。
- `label` と明示された `description` は前後の空白を含めて送る。非文字列、空文字、空白だけの値は不可。片方だけの `id`、重複、未知の値、非文字列、空白だけの `id` も終了コード 2 で送信前に拒否する。

## 終了コード

| コード | 意味と対処 |
| --- | --- |
| 0 | 201 新規または 200 同一内容の再送。標準出力は `registered: true`、`id`、`case_id` を持つ JSON。dry-run 時は送信予定の JSON |
| 2 | 引数、入力、verdict または送信先が不正。送信前に停止 |
| 3 | トークンの読み込みまたは形式に問題あり。送信前に停止 |
| 4 | HTTP 400 `validation_error`。標準エラーの `field` を確認。取得できない場合は `unknown` |
| 5 | HTTP 401 `unauthorized`。送受信側の設定を確認 |
| 6 | HTTP 409 `fingerprint_mismatch`。上書きせず、人が台帳と既存の登録内容を照合 |
| 7 | 通信障害または 5xx が続き試行上限に到達。登録済みの可能性があるため、復旧後に同じ JSON で再送 |
| 8 | その他の HTTP 応答、受領情報の欠落や `registered: false`。応答契約を確認 |

失敗時の診断は標準エラーに出る。ソケットのタイムアウトは 10 秒。通信障害と 5xx だけを、初回失敗から 1 秒後、次の失敗から 2 秒後に同じバイト列で再試行する（合計最大 3 回）。4xx と `InvalidURL` は再試行しない。応答や接続を閉じる際の例外で確定済みの結果を変更しない。受け側は `(task_id, head_sha, round)` で重複を判定する。同じキーの再送では要約や選択肢の内容・順序も変えない。

## ローカルテスト

リポジトリ直下で `python3 -B -m unittest discover -s ops/factory -v` を実行する。`127.0.0.1` にスタブを立て、ソケットが権限で拒否された場合は同じ HTTP ハンドラーをメモリ上で動かす。資格情報は実行時に生成する使い捨てのダミーのみを使う。
