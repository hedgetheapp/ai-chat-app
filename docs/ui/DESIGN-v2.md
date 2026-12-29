# DESIGN-v2.md — AIチャット（仮称）UIデザイントークン正本（v2 / Google Chat風）

| 項目 | 内容 |
| --- | --- |
| 版 | v2.1（2026-12-20 確定版） |
| 位置づけ | 個人用AIワークスペース「AIチャット（仮称）」の **新UI設計（Google Chat / Material Design 3 ベース）** のデザイントークン正本 |
| 変更の背景 | 旧 `DESIGN.md`（v0）およびデザインA（`task/ui-design-a-impl`）を置き換える新正本。PC/Android 双方で「視認性・密度・自分とAIの区別・常設ノイズ削減」を両立する |
| 実装前提 | Web UI（React + Tailwind CSS 4 + shadcn/ui）を主線とし、スマホ幅（390×844）を主評価、PC幅（1280×800〜）を従評価とする |
| 出力契約 | 本書のトークンは `apps/web/src/index.css` に `@theme static` で定義し、ビルド成果物に全量出力する |

---

## 1. カラー原則とトークン

### 原則
1. **白地キャンバス＋薄いクローム**：メッセージ本文は純白（`#FFFFFF`）、サイドバー・ヘッダー補助帯・下部ナビは薄いクールグレー（`#F6F8FC`）で区切る。装飾グラデーションは使わない（自宅モードRPGのPhase 2演出を除く）。
2. **自分とAIの視覚分離（メイン・スレッド共通・左右バブル統一 B2：2026-12-26 決定 U-07）**：**自分の発言は右寄せ（薄グレー `#F1F3F4` 角丸バブル・アバターなし・左下外に `HH:MM`）**、**AIの発言は左寄せ（丸アバター外置き＋バブル上に名前/役割＋極薄メンバー色バブル枠線なし・右下外に `HH:MM`）** に左右分離し、造形と時刻位置を完全に対称統一する。バブル内のカード（タスク整理案等）は純白 `#FFFFFF`＋薄枠 `#E3E7ED` として二重枠を避ける。
3. **色だけに頼らない**：状態は必ず日本語ラベルと併用し、本文・副次テキスト・状態バッジは WCAG 2.2 AA（4.5:1以上）を満たす。
4. **強い色は「主操作」と「いま対応すべき状態」だけ**：通常稼働時は静かに保ち、`あなたの承認待ち`・`失敗`・`認証停止`・`手動停止` のみに明確な色を使う。

### 共通色（Tailwind CSS 4 `@theme static`）

```css
@theme static {
  /* ベース面 */
  --color-background: #ffffff;          /* 会話・本文のメインキャンバス */
  --color-chrome: #f6f8fc;              /* PC外枠・左ナビ・Android下部ナビ・補助帯 */
  --color-surface: #ffffff;             /* カード・ダイアログ・右パネル */
  --color-surface-subtle: #f0f4f9;      /* 入力ピル・日付セパレータピル・非選択チップの塗り */

  /* 境界線 */
  --color-border: #e3e7ed;              /* 区画の仕切り線（1px） */
  --color-border-strong: #dadce0;       /* カード・ボタン・入力部品の輪郭 */

  /* テキスト（コントラスト 4.5:1 以上） */
  --color-foreground: #1f1f1f;          /* 本文・見出し・話者名 */
  --color-muted-foreground: #444746;    /* 副次ラベル・アイコン */
  --color-subtle-foreground: #5f6368;   /* 時刻・メタデータ・プレースホルダ */

  /* アクセント（1色系統：Google Blue） */
  --color-accent: #0b57d0;              /* 主操作・リンク・送信アイコン */
  --color-accent-hover: #0842a0;        /* 主操作ホバー */
  --color-accent-foreground: #ffffff;   /* 主操作上の文字 */
  --color-accent-soft: #d3e3fd;         /* アクティブナビピル（M3） */
  --color-accent-soft-fg: #041e49;      /* アクティブナビピル上の文字 */
  --color-self-message-bg: #f1f3f4;     /* 自分の発言バブルの背景（AIテーマカラーと被らないニュートラル） */
  --color-self-message-border: #1f1f1f; /* 本人識別アクセント（スレッドプレビュー等） */
  --color-ring: #0b57d0;                /* フォーカスリング */

  /* 状態バッジ（前景 / 背景） */
  --color-state-idle-foreground: #444746;
  --color-state-idle-background: #f0f4f9;
  --color-state-working-foreground: #137333;
  --color-state-working-background: #e6f4ea;
  --color-state-awaiting-foreground: #b06000;
  --color-state-awaiting-background: #fef7e0;
  --color-state-awaiting-border: #fcd34d;
  --color-state-failed-foreground: #c5221f;
  --color-state-failed-background: #fce8e6;
  --color-state-complete-foreground: #137333;
  --color-state-complete-background: #e6f4ea;

  /* 破壊的操作（失敗表示とは役割分離） */
  --color-destructive-foreground: #c5221f;
  --color-destructive-background: #ffffff;
  --color-destructive-border: #f28b82;

  /* 稼働インジケータ */
  --color-presence-connected: #1e8e3e;
  --color-presence-stale: #b06000;
  --color-presence-unavailable: #5f6368;

  /* AIメンバー固有テーマカラー（話者名・アバター・極薄バブル背景・バトンチップ） */
  --color-member-blue: #1967d2;
  --color-member-blue-soft: #e8f0fe;
  --color-member-blue-bubble: #f3f7fe;
  --color-member-green: #137333;
  --color-member-green-soft: #e6f4ea;
  --color-member-green-bubble: #f3faf5;
  --color-member-purple: #7627bb;
  --color-member-purple-soft: #f3e8fd;
  --color-member-purple-bubble: #faf5ff;
  --color-member-amber: #b06000;
  --color-member-amber-soft: #fef7e0;
  --color-member-amber-bubble: #fefbf0;
  --color-member-rose: #c5221f;
  --color-member-rose-soft: #fce8e6;
  --color-member-rose-bubble: #fef5f5;
}
```

### AIメンバー固有テーマカラー（アバター・極薄バブル背景・話者名・バトンチップ）
同一AIエンジンから複数メンバーを同居させても、「誰の発言か・誰から誰への指示か」が0.1秒で追えるよう、メンバー設定（S5）で以下のテーマカラーを選択（または自動割当）する。テーマカラーは **丸アバター**・**話者名**・**AIバブルの極薄背景（枠線なし・U-07）**・**バトン先チップ（例：`→ 宛先メンバーへ指示`）** に共通適用する。役割・名前・テーマカラーはユーザーが自由に設定する（以下は表示例）：
- ブルー：前景 `#1967d2` / アバター・チップ `#e8f0fe` / バブル `#f3f7fe`
- グリーン：前景 `#137333` / アバター・チップ `#e6f4ea` / バブル `#f3faf5`
- パープル：前景 `#7627bb` / アバター・チップ `#f3e8fd` / バブル `#faf5ff`
- アンバー：前景 `#b06000` / アバター・チップ `#fef7e0` / バブル `#fefbf0`
- ローズ：前景 `#c5221f` / アバター・チップ `#fce8e6` / バブル `#fef5f5`
- 本人（清志）：右寄せバブル背景 `#f1f3f4`（アバター・左線なし）

### 状態色との混同防止と6人目以降の割当

メンバー色のアンバー（`#b06000` / `#fef7e0`）は状態「承認待ち」、ローズ（`#c5221f` / `#fce8e6`）は状態「失敗」と近い色系統である。そのため、メンバー色が amber / rose でも状態バッジと混同しないよう、視覚的な役割を次のとおり分離する（原則3「色だけに頼らない」の適用）：

- **メンバー色は、丸アバター・話者名・極薄バブル背景（枠線なし）・宛先チップ（バトン先チップ）に使う**（話者の識別専用）。
- **状態色は、日本語ラベル＋枠線付きバッジに使う**（状態の表示専用。警告帯・状態チップもこの区分とする）。

同じ色系統でも、使われる要素と形（枠線なし極薄バブル vs 枠線＋ラベル付きバッジ）が異なるため混同しない。

**6人目以降の割当**：テーマカラーは5色パレットを循環して割り当てる。割り当てた色はユーザーが手動で変更できる。

- **モード優先順位（U-03）**：まずは **会社モード（ビジネスUI）** を完成形として優先構築する。自宅モード（RPG演出・Lv／EXPバー・称号・進化フレーム等）の見た目・演出は後続フェーズで検討する（裏側のデータ計測土台のみ維持）。

---

## 2. タイポグラフィ（Google Chat 準拠・全端末統一：2026-12-26 決定 U-06）

| トークン | 値 | 用途 |
| --- | --- | --- |
| `--font-sans` | `"Inter", "Noto Sans JP", sans-serif` | PC / Android 全端末で統一（Windows の `Yu Gothic UI` 優先を廃止）。英数字は `Inter`、日本語は `Noto Sans JP`（ウェイト `400 / 500 / 600` を Google Fonts 動的サブセット配信または同梱） |
| `--font-mono` | `"JetBrains Mono", ui-monospace, monospace` | 時刻・セッションID・経過時間・差分行・数値（`tabular-nums` 併用） |

| 役割 | サイズ | 行間 | ウェイト | 備考 |
| --- | --- | --- | --- | --- |
| 会話本文 / タスク名 | `14px` | `20px`（`1.43`） | `400` | Google Chat 基準。太字を多用しない |
| ノート本文（U-20） | PC `14px` / Android `13px` | PC `19px` / Android `18px` | `400` | チャットよりさらに詰めた高密度メモ表示 |
| 話者名 / セクション見出し | `13.5px` | `18px` | `600` | 本文よりわずかに小さく太さで区別 |
| 時刻 / メタ / バッジ / 行番号 | `11px〜11.5px`（一覧更新者 `9.5〜10px`） | `15px` | `400〜500` | 副次色 `--color-subtle-foreground`（日時 `YYYY/MM/DD HH:MM` 統一） |
| 画面タイトル（ヘッダー） | `16px` | `22px` | `500` | 過度に大きくしない |
| ノート H1 / H2（U-20） | PC `19px` / `15px`（Android `17px` / `14px`） | `1.35` | `600` | ライブプレビュー見出し（最上部 H1 直接編集可） |

---

## 3. レイアウト寸法・角丸・モーション

### レイアウト寸法
| トークン | 値 | 用途 |
| --- | --- | --- |
| `--size-header-mobile` | `52px`（ノート編集 S18 は `40px`・U-20） | Android 1行ヘッダー高 |
| `--size-header-pc` | `56px`（右パネルノートバーは `36px`・U-20） | PC 中央・右パネルのヘッダー高 |
| `--size-bottomnav` | `60px` | Android Material 3 下部ナビ高（セーフエリア別） |
| `--size-pc-sidebar` | `232px`（範囲 `180px〜360px`） | PC 左ナビ幅（ドラッグリサイズ・表示切替・端末保存） |
| `--size-pc-sidebar-rail` | `56px` | PC 左ナビ折りたたみ時のアイコンのみ（ミニレール）幅（U-15） |
| `--size-mobile-drawer` | `260px`（最大 `74vw`） | Android 左スライドドロワー幅（Galaxy S23 幅 `360px` 基準・U-15） |
| `--size-nav-row-pc` / `--size-nav-row-mobile` | `32px` / `38px`（隙間 `2px`） | PC 左ナビ／Android ドロワーの項目行高（U-15） |
| `--size-pc-companion` | `392px`（範囲 `300px〜560px`） | PC 右コンパニオンパネル幅（ドラッグリサイズ・表示切替・端末保存） |
| `--size-pane-resize-handle` | `10px` | 左右ペイン境界のリサイズドラッグ領域幅（ホバーで中央3pxバー表示、ドラッグ中0ms追従） |
| `--container-chat-max` | `780px` | PC 会話列の最大幅 |
| `--container-doc-max` | `720px` | ノート編集・差分の最大幅 |
| `--size-touch-target-min` | `44px` | タップ有効領域の下限目安 |

### 角丸
- ピル型（入力欄・ナビ選択・主ボタン・チップ・バッジ・日付セパレータ）：`9999px`
- パネル（PC 中央・右ペイン）：`16px`
- カード（タスク提案・ジョブ・タスク行・差分）：`12px`（バブル内ネストカードは `10px`）
- 発言バブル（U-07）：メイン 自分 `16px 16px 4px 16px` / AI `4px 16px 16px 16px`、スレッド内 自分 `14px 14px 4px 14px` / AI `4px 14px 14px 14px`
- アバター：`9999px`（Android `28px` / PC `30px` / スレッド `24px` / 上部チップ `18px`）

### モーション（2026-12-26 決定 M-01〜M-03・U-15〜U-16・U-21）
- 基本イージング：`cubic-bezier(0.2, 0, 0, 1)`（`--ease-standard`）
- 基本時間：**開く／登場は `180ms〜200ms`、閉じる／退場は `140ms`**。
- バウンス・勝手な自動移動（強制自動スクロール含む）・ホバー展開（「撫でるUI」）は禁止。

| 対象 | 開く / 遷移 | 閉じる / 戻る | スクリム（暗幕） |
| --- | --- | --- | --- |
| **トップ切替**（Android下部4タブ / PC左ナビ） | `100ms` フェードのみ（スライド禁止） | — | なし |
| **Android `☰` 左ドロワー** | 左から `translateX(-100% → 0)` / `200ms` | `translateX(0 → -100%)` / `140ms` | `rgba(31,31,31,0.32)` |
| **Android 階層シート**（S10 スレッド / S18 ノート編集 / 設定下層） | 右から `translateX(24px → 0)`＋`opacity` / `180ms` | `translateX(0 → 24px)`＋`opacity` / `140ms` | なし |
| **Android 詳細ボトムシート**（S13 ジョブ詳細・タスク編集：U-28・U-29） | 下から `translateY(100% → 0)` / `180ms`（最大 `82vh`・ドラッグハンドル） | `translateY(0 → 100%)` / `140ms` | `rgba(31,31,31,0.32)` |
| **PC 右詳細ドロワー**（440px / S13 / S5 / タスク編集） | 右から `translateX(100% → 0)` / `180ms` | `translateX(0 → 100%)` / `140ms` | `rgba(31,31,31,0.20)` |
| **PC 右パネル内 `≡` ノート一覧ドロワー（U-21）** | パネル左端から `translateX(-100% → 0)` / `180ms` | `translateX(0 → -100%)` / `140ms` | `rgba(31,31,31,0.16)` |
| **中央モーダル**（S6 メンバー編成 等） | `scale(0.96 → 1)`＋`opacity` / `180ms` | `scale(1 → 0.96)`＋`opacity` / `140ms` | `rgba(31,31,31,0.32)` |
| **未読ピル・トースト・異常帯** | `translateY(8px → 0)`＋`opacity` / `160ms` | `opacity` / `140ms` | なし |
| **アコーディオン／統一折りたたみ帯**（アーカイブ済み・ボード `完了・中止`・タスクの時間帯セクション帯・接続詳細：U-15・U-27・U-29・U-32・U-33） | `›` 90°回転＋高さ展開 / `180ms` | 折りたたみ / `140ms` | なし |
| **並び替え ＆ 双方向 D&D**（プロジェクト U-16・タスク U-29／U-33・ノート U-21） | 持ち上げ・ドロップゾーン出現 `140ms` / 他行退避 `160ms` | 定着・切替 `140〜180ms`（タスクは定着と同時に開始時刻・終了予定が `140ms` フェード更新＝U-33） | なし |
| **FAB → 新規タスク追加シート**（S15：U-33） | FAB 押下 `scale(0.93)` / `100ms`、シートは Android ボトムシート／PC 右ドロワーで `180ms` | シート `140ms` | Android `rgba(31,31,31,0.32)` / PC `rgba(31,31,31,0.20)` |
| **実行中タスク打刻・切替**（S15：U-33） | 前行解除 `120ms` / 新行強調 `160ms` | — | なし |
| **ボードカード `✓ 承認`**（S14：U-32） | カード消去（フェード＋高さ折りたたみ）`180ms` / 下段の詰め・トースト `160ms` | — | なし |
| **コンポーザ ポップオーバー（宛先・`@`・`/` ノート参照：U-23〜U-24）** | `translateY(6px → 0)`＋`opacity` / `140ms`（`▾` 180°回転） | `translateY(0 → 4px)`＋`opacity` / `100ms` | なし |
| **引用プレビューバー展開（U-25）** | `grid-template-rows: 0fr → 1fr`＋`opacity` / `140ms` | `1fr → 0fr`＋`opacity` / `100ms` | なし |
| **PC 右クリックメニュー / Android 長押しメニュー・選択専用シート（U-26）** | PC `120ms`（`translateY(-4px → 0)`＋`opacity`）/ Android `160ms` | `100ms`（シート `140ms`） | PC なし / Android 軽暗幕 |

- **待機 → 確定 昇格（`pendingAgents` → `messages`）**：待機行はバブルなしで表示し、確定時は待機行を `grid-template-rows: 1fr → 0fr`＋`opacity: 1 → 0`（`140ms`）で畳み、確定行の極薄メンバー色バブルを `opacity: 0 → 1`＋`translateY(4px → 0)`（`180ms`）で登場。着地直後に該当メンバーのハイライト色（`--member-color-soft`）を `600ms` で通常の極薄バブル色（`--member-color-bubble`）へフェードアウトさせる（引用ブロックタップ時の元発言ジャンプ強調も同じく `600ms` ハイライト減衰・U-25）。なお待機3点ドットのみ例外的に控えめバウンス（上下 `3px`・`1.4s ease-in-out infinite`）を許可する（画面遷移・モーダル等のバウンス禁止は維持。U-09）。
- **PC サイドペイン開閉・リセット**：左ペイン `◧` は幅 `232px` ⇄ **アイコンのみミニレール（`56px`）** へ `180ms` で伸縮（U-15）。右ペイン `◨` は `180ms` で開閉し、閉じた瞬間に中央ヘッダー右端へ `◨` が `140ms` フェード出現（開く時は即時非表示）。ドラッグ中のみ `transition: none`、ダブルクリック既定幅リセットは `140ms`。
- **`prefers-reduced-motion: reduce` 対応**：`translate` / `scale` / ハイライト減衰 / 3点ドットバウンスを無効化し、`0ms` 即時切替または静止表示のみとする。

---

## 4. アイコンセット統一 ＆ アイコン化の線引き（U-16・U-19・U-21）

- **アイコンライブラリ統一（U-16）**：アプリ全体の UI アイコンおよびプロジェクト既定プリセットは **`lucide-react`（線幅 `1.75px`・丸端）** に完全統一する（絵文字混在は行わない）。プロジェクトおよびメンバーのカスタムアイコンのみ、画像アップロード（自動正方形センタークロップ・`128×128px` 軽量リサイズ保存）にも対応する。
- **アイコンのみ（`aria-label` 必須）**：送信（紙飛行機）、ファイル添付（クリップ）、音声入力（マイク）、スレッド一覧ショートカット（💬＋件数バッジ）、メンバーボタン（重なり丸アバター・案B、最大幅 `50px` 固定、タップで一覧＋S6編成）、VM 稼働状態ドット（チャット名後ろの真円 `8×8px`・緑 `#1E8E3E` オンライン／灰 `#5F6368` オフライン／赤 `#C5221F` エラー、ツールチップ必須）、戻る（←）、閉じる（×）、メニュー（☰ / ≡ / ⋯）、左右ペイン表示切替（◧ / ◨）、前日／翌日（‹ / ›）、検索、ドラッグハンドル（⋮⋮）、ノート一覧のピン留め（`Pin`）、Android ノートキーボード直上補助バーの各アイコン、PC ミニレール時の各ナビアイコン（ホバーでツールチップ必須）
- **アイコン＋文字**：Android 下部ナビ（会話／タスク／ボード／ノート）、PC 中央ヘッダータブ（会話／ノート）、PC 右パネルタブ（スレッド／ボード／ノート）、ノート `✦ AI参照` トグル（Lucide `Sparkles`）、左サイドバー／Android 左ドロワー（`プロジェクト` 見出し左のフォルダアイコン含む）、設定トップ縦リスト、新規追加（＋ 新規追加）、Google でログイン（SSO）
- **文字必須**：状態バッジ（確認／実行中／完了／失敗／認証停止）、確認バー（`● 確認：N件 ›`）、破壊的操作（停止／無効にする／取消／却下／ログアウト）、接続確認、日付未指定
