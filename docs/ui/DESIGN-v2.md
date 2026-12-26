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
2. **自分とAIの視覚分離（メイン・スレッド共通・左揃え維持）**：会話の視線は全員左端で揃えつつ、**全員の発言に左カラーライン（メイン `3px` / スレッド `2.5px`、自分の発言は黒 `#1F1F1F`、AIは各メンバーのテーマカラー）** を配置する。AIの発言は純白（`#FFFFFF`）のままにし、**自分の発言だけ控えめな薄グレー背景（`#F1F3F4`）** を付けることで、テーマカラーと衝突せず0.1秒で話者を識別できる。
3. **色だけに頼らない**：状態は必ず日本語ラベルと併用し、本文・副次テキスト・状態バッジは WCAG 2.2 AA（4.5:1以上）を満たす。
4. **強い色は「主操作」と「いま対応すべき状態」だけ**：通常稼働時は静かに保ち、`あなたの承認待ち`・`失敗`・`認証停止`・`手動停止` のみに明確な色を使う。

### 共通色（Tailwind CSS 4 `@theme static`）

```css
@theme static {
  /* ベース面 */
  --color-background: #ffffff;          /* 会話・本文のメインキャンバス */
  --color-chrome: #f6f8fc;              /* PC外枠・左ナビ・Android下部ナビ・補助帯 */
  --color-surface: #ffffff;             /* カード・ダイアログ・右パネル */
  --color-surface-subtle: #f0f4f9;      /* 入力ピル・非選択チップの塗り */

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
  --color-self-message-bg: #f1f3f4;     /* 自分の発言ブロックの背景（AIテーマカラーと被らないニュートラル） */
  --color-self-message-border: #1f1f1f; /* 自分の発言ブロックの左線 */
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

  /* AIメンバー固有テーマカラー（アバター・左線・バトンチップ） */
  --color-member-blue: #1967d2;
  --color-member-blue-soft: #e8f0fe;
  --color-member-green: #137333;
  --color-member-green-soft: #e6f4ea;
  --color-member-purple: #7627bb;
  --color-member-purple-soft: #f3e8fd;
  --color-member-amber: #b06000;
  --color-member-amber-soft: #fef7e0;
  --color-member-rose: #c5221f;
  --color-member-rose-soft: #fce8e6;
}
```

### AIメンバー固有テーマカラー（アバター・バトンチップ・チャット／スレッド共通左線）
同一AIエンジンから複数メンバーを同居させても、「誰の発言か・誰から誰への指示か」が0.1秒で追えるよう、メンバー設定（S5）で以下のテーマカラーを選択（または自動割当）する。テーマカラーは **丸アバター**・**メインチャットおよびスレッド内の左線（メイン `3px` / スレッド `2.5px`、AI背景は純白 `#FFFFFF` のまま薄背景は付けない）**・**バトン先チップ（例：`→ 宛先メンバーへ指示`）** に共通適用する。役割・名前・テーマカラーはユーザーが自由に設定する（以下は表示例）：
- ブルー：`#1967d2` / アバター背景 `#e8f0fe`
- グリーン：`#137333` / アバター背景 `#e6f4ea`
- パープル：`#7627bb` / アバター背景 `#f3e8fd`
- アンバー：`#b06000` / アバター背景 `#fef7e0`
- ローズ：`#c5221f` / アバター背景 `#fce8e6`
- 本人（清志）：`#1f1f1f` / `#ffffff`（本人発言のみ控えめな `#f1f3f4` 背景・左線 `#1f1f1f`）

### 状態色との混同防止と6人目以降の割当

メンバー色のアンバー（`#b06000` / `#fef7e0`）は状態「承認待ち」、ローズ（`#c5221f` / `#fce8e6`）は状態「失敗」と、前景・背景とも同値である。そのため、メンバー色が amber / rose でも状態バッジと混同しないよう、視覚的な役割を次のとおり分離する（原則3「色だけに頼らない」の適用）：

- **メンバー色は、左線・アバター・宛先チップ（バトン先チップ）に使う**（話者の識別専用）。
- **状態色は、日本語ラベル＋枠線付きバッジに使う**（状態の表示専用。警告帯・状態チップもこの区分とする）。

同じ色でも、使われる要素と形が異なるため混同しない。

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
| 会話本文 / タスク名 / ノート本文 | `14px` | `20px`（`1.43`） | `400` | Google Chat 基準。太字を多用しない |
| 話者名 / セクション見出し | `13.5px` | `18px` | `600` | 本文よりわずかに小さく太さで区別 |
| 時刻 / メタ / バッジ | `11px〜11.5px` | `15px` | `400〜500` | 副次色 `--color-subtle-foreground` |
| 画面タイトル（ヘッダー） | `16px` | `22px` | `500` | 過度に大きくしない |
| ノート H1 / H2 | `20px` / `15.5px` | `1.35` | `600` | ライブプレビュー見出し |

---

## 3. レイアウト寸法・角丸・モーション

### レイアウト寸法
| トークン | 値 | 用途 |
| --- | --- | --- |
| `--size-header-mobile` | `52px` | Android 1行ヘッダー高 |
| `--size-header-pc` | `56px` | PC 中央・右パネルのヘッダー高 |
| `--size-bottomnav` | `60px` | Android Material 3 下部ナビ高（セーフエリア別） |
| `--size-pc-sidebar` | `232px`（範囲 `180px〜360px`） | PC 左ナビ幅（ドラッグリサイズ・表示切替・端末保存） |
| `--size-pc-companion` | `392px`（範囲 `300px〜560px`） | PC 右コンパニオンパネル幅（ドラッグリサイズ・表示切替・端末保存） |
| `--size-pane-resize-handle` | `10px` | 左右ペイン境界のリサイズドラッグ領域幅（ホバーで中央3pxバー表示、ドラッグ中0ms追従） |
| `--container-chat-max` | `780px` | PC 会話列の最大幅 |
| `--container-doc-max` | `720px` | ノート編集・差分の最大幅 |
| `--size-touch-target-min` | `44px` | タップ有効領域の下限目安 |

### 角丸
- ピル型（入力欄・ナビ選択・主ボタン・チップ・バッジ）：`9999px`
- パネル（PC 中央・右ペイン）：`16px`
- カード（タスク提案・ジョブ・タスク行・差分）：`12px`
- 発言ブロック（全員共通）：メイン `4px 12px 12px 4px` / スレッド内 `4px 10px 10px 4px`（左線側のみ4px）
- アバター：`9999px`（会話 `28px` / PC `30px` / スレッド `24px` / 上部チップ `18px`）

### モーション（2026-12-26 決定 M-01〜M-03）
- 基本イージング：`cubic-bezier(0.2, 0, 0, 1)`（`--ease-standard`）
- 基本時間：**開く／登場は `180ms〜200ms`、閉じる／退場は `140ms`**。
- バウンス・勝手な自動移動（強制自動スクロール含む）・ホバー展開（「撫でるUI」）は禁止。

| 対象 | 開く / 遷移 | 閉じる / 戻る | スクリム（暗幕） |
| --- | --- | --- | --- |
| **トップ切替**（Android下部4タブ / PC左ナビ） | `100ms` フェードのみ（スライド禁止） | — | なし |
| **Android `☰` 左ドロワー** | 左から `translateX(-100% → 0)` / `200ms` | `translateX(0 → -100%)` / `140ms` | `rgba(31,31,31,0.32)` |
| **Android 階層シート**（S10 スレッド / S19 差分） | 右から `translateX(24px → 0)`＋`opacity` / `180ms` | `translateX(0 → 24px)`＋`opacity` / `140ms` | なし |
| **Android 詳細シート**（S13 ジョブ詳細） | 下から `translateY(24px → 0)`＋`opacity` / `180ms` | `translateY(0 → 24px)`＋`opacity` / `140ms` | なし |
| **PC 右詳細ドロワー**（440px / S13） | 右から `translateX(100% → 0)` / `180ms` | `translateX(0 → 100%)` / `140ms` | `rgba(31,31,31,0.20)` |
| **中央モーダル**（S20 リンク操作 等） | `scale(0.96 → 1)`＋`opacity` / `180ms` | `scale(1 → 0.96)`＋`opacity` / `140ms` | `rgba(31,31,31,0.32)` |
| **未読ピル・トースト・異常帯** | `translateY(8px → 0)`＋`opacity` / `160ms` | `opacity` / `140ms` | なし |

- **待機 → 確定 昇格（`pendingAgents` → `messages`）**：待機行は `grid-template-rows: 1fr → 0fr`＋`opacity: 1 → 0`（`140ms`）で畳み、確定行は `opacity: 0 → 1`＋`translateY(4px → 0)`（`180ms`）で登場。着地直後に該当メンバーの薄背景（`--member-color-soft`）を `600ms` で純白へフェードアウトさせ、並列完了・順番入れ替わり時の着地先を明示する。
- **PC サイドペイン開閉・リセット**：`◧`/`◨` 開閉は `180ms`（ドラッグ中のみ `transition: none`）、ダブルクリック既定幅リセットは `140ms`。中央ヘッダーの再表示ボタンは閉じた瞬間に `140ms` フェード出現し、開く時は即時非表示とする。
- **`prefers-reduced-motion: reduce` 対応**：`translate` / `scale` / ハイライト減衰を無効化し、`0ms` 即時切替または最小限の `opacity` 切替のみとする。

---

## 4. アイコン化の線引き

- **アイコンのみ（`aria-label` 必須）**：送信（紙飛行機）、ファイル添付（クリップ）、音声入力（マイク）、スレッド一覧ショートカット（💬＋件数バッジ）、戻る（←）、閉じる（×）、メニュー（☰ / ⋯）、左右ペイン表示切替（◧ / ◨）、前日／翌日（‹ / ›）、検索、ドラッグハンドル（⋮⋮）
- **アイコン＋文字**：下部ナビ（チャット／タスク／ボード／ノート）、左サイドバー、新規追加（＋ 追加）、Google でログイン（SSO）
- **文字必須**：状態バッジ（承認待ち／実行中／完了／失敗／認証停止）、破壊的操作（停止／無効にする／取消／却下）、接続確認、日付未指定
