> 来歴：2026-12-25、受け渡しパッケージ `ai-chat-ui-v2-dev-handover`（v2.1）から正本として本リポジトリ `docs/ui/` へ取り込み（仕組み化 段1）。以降の正本は本フォルダ。パッケージ側は証跡。仕様本文と食い違う本人の決定は `decisions.md` が優先する。

# AIチャット（仮称）新UI設計 開発受け渡しパッケージ（v2.1 / 2026-12-20）

清志さん承認済みの新UI設計（Google Chat / Material Design 3 ベース）一式です。
旧 `DESIGN.md`（v0）および未マージのデザインA（`task/ui-design-a-impl`）を置き換える **新しいUI正本** として、`main` 起点での実装に使用してください。

## 同梱ファイル一覧

| ファイル | 役割 |
| --- | --- |
| `DESIGN-v2.md` | **デザイントークン正本**（`@theme static` CSS変数、カラー、タイポグラフィ、寸法、角丸、モーション、アイコン化線引き） |
| `ui-spec-v2.md` | **画面仕様書＋画面遷移図**（C1＋S1〜S21の全画面マッピング、PC/Android構成差、機能契約、受け入れ条件） |
| `components-and-states-v2.md` | **コンポーネント詳細・状態変化・異常系・旧仕様との機能差分表** |
| `mockups/` | **全27枚の参照モック画像**（PC 1280×800 / Android 390×844 のペア＋折りたたみ参考） |

## 読み順の目安
1. `ui-spec-v2.md` §0 の画面遷移図と `mockups/` で全体像を掴む
2. `components-and-states-v2.md` §4 の「旧仕様からの機能差分」を確認する
3. `DESIGN-v2.md` の `@theme static` を `apps/web/src/index.css` へ適用し、`components-and-states-v2.md` §1〜§3 に沿って部品を実装する
