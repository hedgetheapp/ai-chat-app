> 来歴：2026-12-25、受け渡しパッケージ `ai-chat-ui-v2-dev-handover`（v2.1）から正本として本リポジトリ `docs/ui/` へ取り込み（仕組み化 段1）。以降の正本は本フォルダ。パッケージ側は証跡。仕様本文と食い違う本人の決定は `decisions.md` が優先する。

# AIチャット（仮称）新UI設計 開発受け渡しパッケージ（v2.1 / 2026-12-20）

清志さん承認済みの新UI設計（Google Chat / Material Design 3 ベース）一式です。
旧 `DESIGN.md`（v0）および未マージのデザインA（`task/ui-design-a-impl`）を置き換える **新しいUI正本** として、`main` 起点での実装に使用してください。

## 同梱ファイル一覧

| ファイル | 役割 |
| --- | --- |
| `decisions.md` | **本人の決定の記録（仕様本文より優先）**。本文と食い違う場合はこちらが優先する |
| `DESIGN-v2.md` | **デザイントークン正本**（`@theme static` CSS変数、カラー、タイポグラフィ、寸法、角丸、モーション、アイコン化線引き） |
| `ui-spec-v2.md` | **画面仕様書＋画面遷移図**（C1＋S1〜S21の全画面マッピング、PC/Android構成差、機能契約、受け入れ条件） |
| `components-and-states-v2.md` | **コンポーネント詳細・状態変化・異常系・旧仕様との機能差分表** |
| `tokens-v2-snippet.css` | **デザイントークン＋途中思考UIの CSS リファレンス**（`DESIGN-v2.md` の `@theme static` を適用先 `apps/web/src/index.css` へ貼れる形にしたスニペット） |
| `thinking-types-and-state.ts` | **途中思考・並列待機・思考ログ開閉の状態設計リファレンス**（確定エリア／待機エリアの分離と型定義） |
| `mockups/` | **全30枚の参照モック画像**（PC 1280×800 / Android 390×844 のペア＋折りたたみ参考。2026-12-27 に U-27〜U-30 のボード／ジョブ詳細／タスク参考モック3枚を追加） |
| `reference-gifs/` | **途中思考・モーションの参照 GIF**（思考の展開・要約フロー・単独エージェント全フロー。2026-12-27 に U-27〜U-30 のボード／タスクのモーション GIF 3点を追加） |

## 読み順の目安
1. `decisions.md`（仕様本文より優先する本人の決定を最初に確認する）
2. `ui-spec-v2.md` §0 の画面遷移図と `mockups/` で全体像を掴む
3. `components-and-states-v2.md` §4 の「旧仕様からの機能差分」を確認する
4. `DESIGN-v2.md` の `@theme static` を `apps/web/src/index.css` へ適用し、`components-and-states-v2.md` §1〜§3 に沿って部品を実装する
5. 途中思考の状態設計は `thinking-types-and-state.ts`、動き（モーション）の確認は `reference-gifs/` と `DESIGN-v2.md` §3「モーション」を参照する
