# 06 ジョブの状態遷移図（現行）

- 正本：この文書（mermaid＋遷移表）。PNG は生成物であり正本ではない
- 時点：2026-12-26 時点の本番現行
- 根拠：実コード（dev-repo）。事実シートで実確認した版は `8daab8b`（PR #146 マージ時点）で、状態の正本はその版の `packages/shared/src/enums.ts` の `JOB_STATUSES`。現行 main `72b34b5` との差分は Web outbox sender の wakePending 追加のみで本図に影響しないことを差分で確認した。本番配備版との同一性は別途照合していない。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-network-jobs.md`（図06の節）
- 推測・未確認にはその旨を明記した

## 状態遷移図

```mermaid
stateDiagram-v2
    [*] --> queued: 受付（Worker、D1 batch で INSERT）
    queued --> running: claim（Worker。原子性は下記）
    running --> running: 再試行待ち（fail 処分。lease を60秒／300秒先へ張り替え）
    running --> running: lease 失効後の再 claim（at_least_once かつ試行残あり）
    running --> completed: complete 報告を Worker が確定
    running --> failed: 恒久失敗／試行上限（ATTEMPTS_EXHAUSTED）
    running --> manual_review: 結果不明（manual_review_on_unknown）／cancelled 報告に outcome_unknown あり（同ポリシー）／sweep 処分（同ポリシーを取消要求より優先）
    running --> unresumable: SESSION_UNRESUMABLE／claim 時の必須データ欠落
    running --> handoff: handoff 報告（lease 解放）
    running --> waiting_approval: 承認依頼報告（lease 解放）
    running --> cancelled: cancelled 報告（通常）／sweep 処分（取消要求あり・同ポリシーでない場合）
    handoff --> completed: 引き継ぎ確定＋後継 queued を新規作成
    handoff --> failed: ホップ上限（BATON_HOP_LIMIT）
    waiting_approval --> completed: 承認確定＋後継 queued を新規作成
    waiting_approval --> cancelled: 却下
    queued --> cancelled: 利用者の取消（即時）
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    unresumable --> [*]
```

- 終端は completed／failed／cancelled／unresumable の4つ。**manual_review は非終端で、出口（再実行／破棄の決定経路）は未確認**のため、図に遷移を描かない（注記参照。出口が存在しないという断定でもない）
- 取消の扱いは3つに分かれる：①queued と lease の無い running は利用者の取消で即時 cancelled。②lease のある running への取消は `cancel_requested=1` を立てるだけで、その時点では running のまま。③保持者の cancelled 報告の行き先は通常は cancelled だが、`manual_review_on_unknown` のジョブで報告に `outcome_unknown` があれば manual_review になる。lease 失効後の sweep も同ポリシーを取消要求より優先する（下記「失敗の処分」の sweep の優先順）。なお取消後に complete／fail が確定できないのは、保持者の報告の受理条件が `cancel_requested=0` であるためで、cancelled 報告の受理条件とは別の話

## 状態の意味（実物どおり）

| 状態 | 終端 | 要対応 | 意味 |
|---|---|---|---|
| queued | ― | ― | 受付済み・未 claim。先行ターン未終端／同一会話・同一メンバーに有効 lease の running がある間は claim されない |
| running | ― | ― | lease 保持者が実行中。再試行待ち（下記）も見かけ上この状態のまま |
| handoff | ― | ― | 引き継ぎが報告され lease 解放済み。後継ジョブはまだ作られていない |
| waiting_approval | ― | 要 | 承認依頼が報告され lease 解放済み。利用者の確定／却下待ち |
| manual_review | ―（非終端） | 要 | 結果不明などで自動再実行を止めた状態。先行ターン判定では未終端として後続をブロックする |
| unresumable | 終端 | 要 | 継続セッション再構成不能・必須データ欠落など。黙って続行しない |
| completed | 終端 | ― | 結果が確定発言として messages に入った |
| failed | 終端 | 要 | 恒久失敗／試行上限到達 |
| cancelled | 終端 | ― | 取消の確定（途中出力つきの場合あり） |

- 表示側は別層：表示状態は上記9値＋Web ローカルの `queued_local`（D1 の status ではない）の10値で、正規5状態（waiting／working／awaiting_action／failed／completed）へ写像される

## claim の原子性と再 claim

- 候補条件と確定 UPDATE で同一の述語を使う：`cancel_requested=0` かつ（queued、または lease 失効済み running で `retry_policy=at_least_once` かつ `attempt_generation < max_attempts`）かつ、先行ターンに未終端がなく、同一会話・同一メンバーに有効 lease の running が他にない
- 確定はガード（EXISTS）付き batch で行い、Runner 経路では最終文の `changes === 1` でなければ claim 不成立。lease＋世代の CAS 形が二重実行を防ぐ根拠
- lease 長は経路で違う：Runner 経路 60秒／MCP 経路（たわし席）10分。MCP 経路は claim_request の指紋（SHA-256、原値は保存しない）を履歴表に残し、**lease が切れた後に同じ依頼で新しい世代は配らない**
- started_at は claim では設定されず、保持者の started 報告で一度だけ記録される

## 失敗の処分（classifyFailure が状態遷移を決める）

優先順位はコードで固定：unresumable ＞ manual_review ＞ 恒久 failed ＞ 再試行待ち ＞ 上限 failed。

| 処分 | 条件 | 結果 |
|---|---|---|
| unresumable | コードが SESSION_UNRESUMABLE／claim 時に必須データ欠落 | 終端 |
| manual_review | `manual_review_on_unknown` で結果不明の明示あり、または明示がなくても恒久系でも再構成不能でもない場合 | error_code は EXECUTION_OUTCOME_UNKNOWN に置き換わる |
| failed（恒久） | 恒久系4種：INPUT_LIMIT_EXCEEDED／PROVIDER_CONFIG_INVALID／CLI_INCOMPATIBLE／PROVIDER_AUTH_REQUIRED | 終端 |
| 再試行待ち | 非恒久で試行残あり | status は running のまま。lease を失敗時刻＋遅延（世代1で60秒／世代2以降で300秒）へ張り替え |
| failed（上限） | 非恒久だが `attempt_generation >= max_attempts` | ATTEMPTS_EXHAUSTED。元のコードは error_message の接頭辞に残る |

- sweep（Worker Cron、毎分）の処分は失効済み running のうち3条件のいずれかに当たるものだけ。優先順は固定で、**manual_review_on_unknown → manual_review（取消要求が立っていてもこちらを優先）／cancel_requested=1 → cancelled／試行上限 → failed（ATTEMPTS_EXHAUSTED）**。**どれにも当たらない失効ジョブは処分されず running のまま再 claim を待つ**（「沈黙＝lease 失効から終端を推測しない」の実装形）
- ジョブ種別の既定は registry が正本：chat_reply／task_organize とも `retry_policy=at_least_once`、`max_attempts=3`。`manual_review_on_unknown` は承認の後継ジョブ（baton）で使われる
- handoff の後継は `at_least_once`・max_attempts=3、承認の後継は `manual_review_on_unknown`・ホップ数1から、という非対称がある。ホップ上限（既定5）超過で handoff → failed（BATON_HOP_LIMIT）

## 失敗分類は3層（混ぜない）

| 層 | 中身 | 置き場 |
|---|---|---|
| 処分用 error_code（11種） | 状態遷移の判定に使う列挙 | `packages/shared/src/enums.ts` の `JOB_ERROR_CODES` |
| 表示文言コード（19種） | 利用者向け文言の唯一の正本（W-2 で一元化） | `packages/shared/src/failure-reasons.ts` |
| 非公開の failure_diagnostic | fail 報告時に許可リスト方式で投影した診断（migration 0022）。公開文言とは別物で、claim の応答からは剥がされる | `apps/worker/src/observability/diagnostics.ts` |

- ちゃっぴー席の失敗診断の分類拡張（Part A）は表示・記録側の話で「処分不変」が条件。送信側4分類の変更は未実施のまま本人の判断待ちで、状態遷移には影響しない。Part B（分類の意味変更を含む）は切り離されて未実施

## 状態を変える主体

| 主体 | 役割 |
|---|---|
| Worker | 受付（→queued）、claim の確定、報告の処分決定。実際の UPDATE はすべて Worker が D1 batch で行う |
| Worker Cron（sweep） | 失効＋3条件の処分のみ（毎分、上限50件／回） |
| Runner（保持者） | started／heartbeat（状態は変えない）、complete／fail／cancelled／handoff／承認依頼の各報告（遷移の引き金。確定は Worker） |
| 席アダプタ | 状態を直接変えない。実行結果と error_code／outcome_unknown の提示だけを行い、処分は Worker が決める |
| たわし席 receiver（MCP 書き口） | claim_job／report_started／report_progress／complete_job。fail に相当する道具は無い［そのため失敗側への遷移は sweep と cancel 系に限られると読めるが、実ジョブでの観測はしていない＝推測］ |
| 利用者 | cancel、引き継ぎ確定、承認の確定／却下 |

## 注記（推測・未確認）

- ［未確認］**manual_review の出口**：再実行／破棄など、この状態から先へ進める利用者向けの決定経路は実物確認の範囲で見つからなかった（cancel は 409 `manual_review_requires_decision` で拒否されるのみ）。architecture.md §2.6 の「再実行／破棄を人間が選択」という記述に対応する実装は未確認のため、図では出口を描かず未確認と明記する
- ［未確認］承認の後継 INSERT の max_attempts の列対応（値の並びからは3と読めるが最終照合は未実施）
- ［未確認］handoff／waiting_approval の滞留回収：handoff は claim 先頭の自動確定（最大5件）が唯一の自動経路。waiting_approval は利用者の操作のみと読めるが明示的な記録はない
- ［未確認］ジョブ種別：DDL コメントには doc_draft／council_turn／external_action も列挙されているが、受付可能なのは registry の2種のみ（未統合種別は受付で拒否）
- architecture.md §2.6 は9値＋queued_local を同じ表に並べ、manual_review と unresumable を並列の「要対応」としているが、現行は3層（D1 の9値／表示10値／正規5状態）に分かれ、終端かどうかも状態ごとに違う。本図は enums.ts を正とする
