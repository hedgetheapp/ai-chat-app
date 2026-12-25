# 07 復旧フロー図（VM 入れ替わり→自動復旧、現行）

- 正本：この文書（mermaid＋表）。PNG は生成物であり正本ではない
- 時点：2026-12-26 時点の本番現行（watchdog は intake-15c2、コア SHA-256 `15c2ff62…`）
- 根拠：現行 watchdog の設計・コア実物・recovery.log、コントローラ、復旧自動化の案件記録。根拠の詳細は案件記録 `wave6-work/design-diagrams-inventory-20261225/facts-recovery-data.md`（図07の節）
- 推測・未確認にはその旨を明記した

## 流れ図

```mermaid
flowchart TB
    VM["VM 入れ替わり（外部要因）<br/>boot_id が変わり全プロセス停止。防げない前提"]
    BootRec["boot-id 記録基盤（~/workspace/boot-id/）<br/>記録・診断・通知のみ。復旧判定は駆動しない（別系統）"]
    Poll["フック prod-runner-watch（30秒ポール）<br/>watchdog コア runner-watchdog.sh（intake-15c2）"]
    Judge{"健康判定 3層<br/>生存：管理票と /proc の一致（boot／監督 pid／待受 18080 等）<br/>鮮度：heartbeat の age が −0.5〜90秒<br/>中身：JSON が解釈でき ws_connected=true 等"}
    Class{"分類（7種）"}
    Debounce{"デバウンス<br/>down系：連続3ポール＋90秒<br/>stale：4ポール＋180秒"}
    Budget{"関門：試行予算と抑止条件<br/>30分窓で最大3回・間隔180秒以上<br/>ラッチ／hold／maintenance.flag／未決着取引があれば進まない"}
    Recheck["操作直前の再観測<br/>分類を確定し、該当する1手順だけを選ぶ"]
    ProcA["§5-A boot_mismatch<br/>旧票2件を *.legacy-watchdog-＜時刻＞ へ退避<br/>→ 同じ boot・停止記録不変・不在を確認できた時だけ start"]
    ProcB["§5-B absent<br/>不在と停止証拠を再照合 → start"]
    ProcCD["§5-C／D orphan／stale<br/>取引を記録して stop（上限150秒）→ 停止を当該取引に帰属できた時だけ start"]
    Start["start-prod-runner.sh（上限150秒）<br/>起動順：access-proxy-prod → runner-prod"]
    Health{"健康確認（最大90秒・5秒間隔）<br/>再観測で healthy か"}
    OK["成功確定<br/>recovery.log に recovery-result success start-confirmed<br/>＋ notice restored を記録"]
    Latch["ラッチ（試行予算の枯渇）<br/>操作なし・通知1回<br/>解除は healthy の観測のときだけ"]
    Hold["保留（hold）<br/>操作なし・異常を通知する。本人が maintenance のもとで証拠を突き合わせるまで保持<br/>healthy を見ても解除されない"]
    IndNote["indeterminate<br/>通知のみ。自動操作なし・解除の対象ではない"]
    Uns{"未決着取引があるか"}
    Intentional["intentional_stop<br/>操作なし・失敗に数えず、本人の停止を尊重する<br/>解除の対象ではない"]
    Maint["maintenance.flag あり<br/>復旧も（未委譲の）通知もしない"]

    VM --> Poll
    VM -.並走する別系統（駆動の辺ではない）.-> BootRec
    Poll --> Judge --> Class
    Class -->|healthy| Poll
    Class -->|intentional_stop| Uns
    Uns -->|未決着あり| Hold
    Uns -->|なし| Intentional
    Class -->|indeterminate| Debounce2["デバウンス（連続3ポール＋90秒）後に通知だけ"]
    Debounce2 --> IndNote
    Class -->|boot_mismatch／absent／orphan／stale| Debounce --> Budget
    Budget -->|通過| Recheck
    Recheck -->|boot_mismatch| ProcA
    Recheck -->|absent| ProcB
    Recheck -->|orphan／stale| ProcCD
    ProcA -->|条件成立| Start
    ProcA -->|不成立・途中で停止証拠が変化| Hold
    ProcB --> Start
    ProcCD -->|停止の帰属を証明できた| Start
    ProcCD -->|帰属を証明できない・終結不明| Hold
    Start -->|正常に起動を終えた| Health
    Start -->|失敗（非0終了。C／D の stop 後の失敗を含む）・未決着（タイムアウト等）| Hold
    Start -->|§5-B の立証済み起動前終了のみ| Retry["次ポールで予算内の再試行を検討<br/>即再試行・成功扱いはしない"]
    Health -->|healthy| OK
    Health -->|不明・失敗| Hold
    Budget -->|予算枯渇| Latch
    Budget -->|hold・未決着取引あり| Hold
    Maint -.全体に効く抑止.-> Poll
```

## 読み方・要点

- 検知は2系統あるが役割が違う。watchdog 本体は `/proc/sys/kernel/random/boot_id` を直接読んで判定する。`~/workspace/boot-id/` は dots-bridge-watch による記録専用の別系統で、復旧判定を上書きしない（図で駆動の辺を引くと誤りになる）
- 復旧対象は prod Runner 一式のみ（役割 `runner-prod` と `access-proxy-prod` の2役割）。staging Runner、prod Worker・D1（Cloudflare 側）、たわし席 receiver は対象外
- 状態・証拠（管理票・state・recovery.log）はすべてホーム側にあり、VM 入れ替わりで消えない
- 自動復旧の成功条件は watchdog の健康確認（3層の再観測で healthy）まで。**3席の往復確認は自動経路に入っていない**（手動手順の最終段にだけある）
- 主経路に共通する前提：操作は排他取得のもとで行い、操作の直前に証拠を再照合し、操作の前に取引を永続化する
- start の出口は3つに分かれる：正常に起動を終えた場合だけ健康確認へ進む。失敗（非0終了。§5-C／D の stop 後の start 失敗を含む）と終了が未決着（タイムアウト等）の場合は健康確認へ進めず hold に入り、異常を通知する。例外は §5-B の立証済み起動前終了だけで、その場合のみ次ポールで予算内の再試行を検討できる（即再試行や成功扱いにはしない。一般の非0終了には広げない）
- 未決着取引の優先：次ポールで「管理票なし・現行 boot の停止記録あり」と意図した停止に見える観測でも、未決着取引があれば intentional_stop ではなく hold を優先する。本人の照合を経ずに、未決着を正常な停止として終えない（未決着取引のない通常の intentional_stop は hold にはしない）

## 分類と扱い（現行 watchdog の設計が正本）

| 分類 | 条件 | 自動復旧 |
|---|---|---|
| healthy | 3層すべて合格 | しない |
| intentional_stop | 管理票が両役割とも無く、現行 boot の停止記録が両役割にある（本人の停止に見える観測）。ただし未決着取引がある場合は hold を優先する | しない（自動で覆さない） |
| boot_mismatch | 管理票の boot が現行 boot と違う（VM 入れ替わり） | する（§5-A） |
| absent | 管理票が両役割とも無く、intentional_stop でもない | する（§5-B） |
| orphan | 現行 boot の管理票はあるが監督役または構成員が実在しない | する（§5-C、stop→start） |
| stale | プロセスはすべて実在するが鮮度または中身（ws_connected）で落ちる | する（§5-D、stop→start） |
| indeterminate | 票の破損・版不一致、同一性不一致、管理外の実在プロセス検出、片側だけの旧 boot 票など「実在も不在も証明できない」状態 | しない（通知だけ） |

- 優先順の注意：maintenance／停止処理中、片側だけの停止記録、停止証跡の混在、管理外プロセスと同一性未確定は、先に止める側に倒れる

## 手動へ落ちる条件（安全装置）

1. **試行予算の枯渇→ラッチ**：30分窓3回・間隔180秒。ラッチ中は自動操作ゼロで、解除は healthy の観測のときだけ（boot 変化・窓の満了では解除されない）
2. **indeterminate**：証明できない状態は自動で触らない
3. **hold（未決着取引）**：タイムアウト、呼出し中の親消失、復旧後の状態不明など。次のポールでも新規操作せず、本人が maintenance のもとで突き合わせて解くまで保持（自動消去はない）
4. **maintenance.flag あり**：復旧も（未委譲の）通知もしない
5. **intentional_stop**：本人の停止を自動で覆さない
6. **開始の拒否条件**（§5-A）：片側だけの停止記録、停止処理中の印、現行 boot の停止証拠、管理外プロセスの実在、18080 が未知の主体に占有、など
7. **監視側の故障（ops_fault）**：操作ロック・ログ故障等が続く間は復旧不適格として失敗を返し続ける

## 実証（recovery.log の実数、2026-12-26 再集計）

- 自動復旧の成功は総数17件。現行版 intake-15c2 の反映（2026-12-25 06:48 JST）以降は10件で、いずれも boot_mismatch → 退避 → start → 成功確定 → healthy → 通知、の一式がログに揃っている
- 旧版 intake-756c には自己永続ロックアウトの欠陥があった（boot 変化のたびに試行時刻を打ち直し、窓が永遠に空かず即ラッチ。2026-12-23〜24 の boot_mismatch 遷移21件すべてでラッチ）。intake-15c2 の変更2（予算会計の修正）と変更1（片側だけの旧 boot 票を indeterminate へ倒す安全性修正）で解消済み

## 手動復旧の定型手順（フォールバックとして現存）

前提照合（読み取り）→ maintenance.flag を立てる → 旧票2件を退避（元票を外す前に退避先とのハッシュ一致を確認）→ stop → 必要なら dev-repo を main へ揃える → start → 新票の照合（boot／identity／待受／heartbeat／ws_connected）→ 旗を外し見張りが healthy へ戻ることを確認 → 3席の往復確認（席側の失敗は復旧失敗と分けて分類）。通算回数は復旧自動化の scope 作成時点で52回目が実施中だった［それ以降の通算は未確認］

## 注記（推測・未確認）

- ［未確認］段2の観測点の個別照合（attempt_epochs が3件→2件になる遷移の瞬間、片側旧 boot 票ケースの本番発生）は未実施で、案件記録への追記も無い。「成功10件（ログ実数）」は書けるが「観測点すべて照合済み」とは書けない
- ［未確認］復旧所要時間（検知→healthy）の実測集計は未実施。標準形の「典型20〜24秒」は標準形側の推定値で現行 prod の実測ではない
- ［未決定］2台目 VM を復旧対象に含める形（見張りの担い手・数値）は未決定
- watchdog 標準形（2026-12-06）と基本設計書 §2.5 の数値（5秒ポール／ブレーカー10分4回／陳腐化180秒）は原型であり、現行 prod の数値（30秒ポール／30分窓3回／鮮度90秒）とは違う。本図は現行 prod の値で描いた
- 冗長化の前提と未決定は `02-redundancy.md`、接続の全体像は `01-overview.md`／`05-network.md`
