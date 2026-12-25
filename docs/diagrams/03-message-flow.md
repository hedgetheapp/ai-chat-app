# 03 投稿→返信の流れ図（現行の実経路）

- 正本：この文書（mermaid）。PNG は生成物であり正本ではない
- 時点：2026-12-25 時点の本番現行
- 根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-overview-flow.md`
- 所要時間は実測がある区間だけ書く。未実測の区間はそう明記する

## A. 通常の席（Gemini／Codex／ちゃっぴー：Runner 経由）

```mermaid
sequenceDiagram
    autonumber
    participant U as 利用者（Web）
    participant OB as outbox（端末内 IndexedDB）
    participant W as Worker
    participant DB as D1 APP_DB
    participant H as RunnerHub（DO）
    participant R as Runner（executor・席アダプタを含む）

    U->>OB: 投稿を登録（queued）
    OB->>OB: 投入直後に sender を起こす（ポーリング待ちではない）
    OB->>W: POST /messages
    W->>DB: 受付を一括書き込み（発言／ジョブ queued／操作記録）
    Note over W,DB: 受付の確定後、次の2つは独立した流れ（全体の順序関係はない）
    par 端末側：ack と表示
        W-->>OB: ack（server_seq・job_ids を含む）
        OB-->>U: ack 時点で自分の行を確定表示（provisional 行。PR #139）
    and サーバー側：通知と claim
        W->>H: notifyJobQueued
        H->>R: WS で job_wakeup を即時 broadcast
        R->>W: claim（即時。WS が届かない場合のポーリング10秒は保険で、通常経路の待ちには入らない）
        W->>DB: claim 確定（lease 発行、changes=1 の時だけ成立）
    end
    R->>R: claim したジョブを executor が席アダプタで実行
    R->>W: started（着手の記録）
    R->>W: 進捗（考え中表示。lease は延長しない別口）
    R->>W: complete（result のハッシュをサーバーが照合）
    W->>DB: 確定発言を書き込み、ジョブを終端へ
    U->>W: 会話 sync のポーリング（活動直後1秒→後は2秒）
    W-->>U: 差分（AI の返信）を表示
```

- provisional 行は表示だけの確定で、実確定の証拠ではない。実確定行は sync の到着で差し替わる

### 区間ごとの実測（根拠のあるものだけ）
| 区間 | 実測 |
|---|---|
| 指名→着手（started−created）の中央値 | Gemini 席 1.4秒／Codex 席 1.3秒。Runner は WS の wakeup で即時 claim しており、ポーリング10秒は通常時の律速ではない |
| 実行時間の中央値 | Gemini 14.1秒／Codex 8.4秒 |
| POST /messages 本体（full 受付） | 1.08〜1.49秒（VM 内から access-proxy 経由の実測。スマホ実回線の値ではない。冪等再生（replay）は 0.59〜0.60秒で別経路） |
| ack→自分の行の確定表示 | PR #139 の適用後は ≈0（以前は sync の当たり外れで 0.04〜2.1秒振れるのが体感遅延の主因だった） |
| 結果投稿→画面表示 | **未実測**。現行はポーリング（1秒／2秒）依存で、この区間の所要時間の数値は記録に無い |

## B. たわし席（Runner を通らない）

```mermaid
sequenceDiagram
    autonumber
    participant U as 利用者（Web）
    participant W as Worker
    participant HK as フック muse-seat-prod-watch（60秒）
    participant RC as receiver（受け手＝Muse 本体）

    U->>W: たわし席を指名して投稿（ジョブは queued のまま残る）
    Note over W: Runner はこのジョブを claim しない（実測済み）
    HK->>RC: pending を検知したら受け手を起こす（無ければ何もしない）
    RC->>RC: 台帳へ予約記録を先に永続化
    RC->>W: /mcp 書き口で claim_job（lease 10分）
    RC->>W: report_started
    RC->>W: complete_job（result のハッシュをサーバーが照合）
    U->>W: 会話 sync のポーリング（A と同じ）
    W-->>U: 返信が確定発言として入り、差分を表示
```

- 本番の無人往復は約97秒・約42秒の実測例がある。97秒の例では投稿→検知が47秒だった。検知周期は60秒だが、全体に占める比率はこの記録からは一般化できない。記録された各例では返信は1件だけで、claim 元は `mcp:` 形式で記録される
- 付与の同期（フック muse-seat-grant-sync、300秒）はジョブの時系列とは独立の仕組みで、新規プロジェクトへの所属・付与の不足行を APP_DB へ冪等に追加する。この図の流れには含めない（詳細は `04-auth-connections.md`）
- プッシュ化（検知を即時にする案）は未決定の案であり、本図は現行のポーリング形で描く

## C. 失敗時の扱い（要点）

- ジョブの再試行：既定は at_least_once、最大3試行（max_attempts=3）。lease が切れた running が再び claim できるのは、未取消かつ at_least_once で試行回数に余りがあり、同一会話の先行ターン／同一メンバーの有効 lease による制限が無い場合だけ。確定は条件付き UPDATE で `changes=1` の時だけ成立する（lease 失効そのものは終端ではない）
- 終端の処分（Worker の毎分 Cron＝lease sweep が行う）：対象は失効済み running のうち、取消要求中／`manual_review_on_unknown`／試行を使い切ったもので、処分は cancelled／manual_review（EXECUTION_OUTCOME_UNKNOWN）／failed（ATTEMPTS_EXHAUSTED）を区別する
- 取消は即時の終了ではない。lease を持つ running への取消は cancel_requested の印付けで、実際の終了は保持者側の後続遷移か、上記の sweep 処分で起こる。「停止依頼」と「終了」は別事実
- 失敗の理由コードは11種、利用者向け文言の表は `packages/shared` の failure-reasons.ts が唯一の正本（19コード。2026-12-25 に一元化し本番配備済み）
- 送信側（outbox）の失敗：一時失敗は指数バックオフ（1秒→最大30秒）で再試行し、長時間の失敗は一時停止（prolonged_failure）になる。認証切れは paused_auth
