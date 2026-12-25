# 設計図（正本）

現行の構成・流れ・認証を映す図の正本置き場。正本はテキスト形式（mermaid）で持ち、PNG は生成物として扱う（差分が見える形を正本にするため）。図が実物とずれたら、図の側を直す。

| 図 | 内容 |
|---|---|
| [01-overview.md](01-overview.md) | 全体構成図（現行） |
| [02-redundancy.md](02-redundancy.md) | 冗長化構成図（VM 2台。前提と未決定を含む） |
| [03-message-flow.md](03-message-flow.md) | 投稿→返信の流れ図（現行の実経路） |
| [04-auth-connections.md](04-auth-connections.md) | 認証・接続・期限の地図 |
| [05-network.md](05-network.md) | ネットワーク接続図（現行） |
| [06-job-states.md](06-job-states.md) | ジョブの状態遷移図（現行） |
| [07-recovery-flow.md](07-recovery-flow.md) | 復旧フロー図（VM 入れ替わり→自動復旧） |
| [08-data-model.md](08-data-model.md) | データモデル図（現行 ER、主要関係） |
| [09-dev-process.md](09-dev-process.md) | 開発体制・正本の合流図 |
| [10-deploy-flow.md](10-deploy-flow.md) | 配備フロー図（現行） |
| [11-screens.md](11-screens.md) | 画面遷移図（主要画面、UI 正本の索引） |

棚卸し（必要な図の一覧と優先度）は案件記録 `wave6-work/design-diagrams-inventory-20261225/inventory.md`。
