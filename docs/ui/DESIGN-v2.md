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
同一AIエンジンから複数メンバーを同居させても、「誰の発言か・誰から誰への指示か」が0.1秒で追えるよう、メンバー設定（S5）で以下のテーマカラーを選択（または自動割当）する。テーマカラーは **丸アバター**・**メインチャットおよびスレッド内の左線（メイン `3px` / スレッド `2.5px`、AI背景は純白 `#FFFFFF` のまま薄背景は付けない）**・**バトン先チップ（`→ カーボンへ設計指示`）** に共通適用する：
- ブルー：`#1967d2` / アバター背景 `#e8f0fe`
- グリーン：`#137333` / アバター背景 `#e6f4ea`
- パープル：`#7627bb` / アバター背景 `#f3e8fd`
- アンバー：`#b06000` / アバター背景 `#fef7e0`
- ローズ：`#c5221f` / アバター背景 `#fce8e6`
- 本人（清志）：`#1f1f1f` / `#ffffff`（本人発言のみ控えめな `#f1f3f4` 背景・左線 `#1f1f1f`）

### 状態色との区別と6人目以降の割当

メンバー色のうち **アンバー（`#b06000` / `#fef7e0`）は状態「承認待ち」、ローズ（`#c5221f` / `#fce8e6`）は状態「失敗」と、前景・背景とも同値** である。混同を防ぐため、色の使い分けは次のとおりとする（原則3「色だけに頼らない」の適用）：

- **適用面の分離**：メンバー色は「話者の識別」専用とし、丸アバター・発言の左線・話者名・バトン先チップにのみ使う。状態色は「状態の表示」専用とし、状態バッジ・警告帯・状態チップにのみ使う。1つの要素に両方を重ねない。
- **形・ラベル・位置で区別する**：状態は必ず日本語ラベル付きのピル形バッジ（例：`承認待ち`／`失敗`）または画面上部の帯で出す。メンバー側は頭文字入りアバター・左線・名前の文字で出す。アンバー／ローズのメンバーと同色の状態バッジが隣り合っても、「ピル＋ラベル（状態）」か「アバター＋名前（人）」かの形と、位置（カード右端・画面上部の帯＝状態／発言の左端＝人）で区別できること。
- **バトン先チップ**は `→ 名前＋宛先文` の形（例：`→ カーボンへ設計指示`）とし、ラベルのみの状態バッジとは形で混同しない。

**6人目以降の割当**：テーマカラーは5色を使い回してよい（色は識別の補助であり、識別の一意性は名前と頭文字アバターが担う）。自動割当は blue → green → purple → amber → rose の順に循環する。ただし同一プロジェクト／同一スレッドに同席するメンバーの間では、空いている色を優先して重複を避ける。重複が避けられない場合はそのまま許容し、名前・頭文字・役割ラベルで区別する。色トークンの追加はしない。

---

## 2. タイポグラフィ（Google Chat 準拠）

| トークン | 値 | 用途 |
| --- | --- | --- |
| `--font-sans` | `"Inter", "Yu Gothic UI", "Noto Sans JP", -apple-system, sans-serif` | 英数字はタイトな `Inter`、日本語はOS標準または `Noto Sans JP` |
| `--font-mono` | `ui-monospace, "SF Mono", Menlo, Consolas, monospace` | セッションID・経過時間・差分行・数値 |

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

### モーション
- 標準：`140ms〜200ms` / `cubic-bezier(0.2, 0, 0, 1)`
- バウンス・勝手な自動移動・ホバー展開（「撫でるUI」）は禁止。`prefers-reduced-motion: reduce` 対応。

---

## 4. アイコン化の線引き

- **アイコンのみ（`aria-label` 必須）**：送信（紙飛行機）、ファイル添付（クリップ）、音声入力（マイク）、スレッド一覧ショートカット（💬＋件数バッジ）、戻る（←）、閉じる（×）、メニュー（☰ / ⋯）、左右ペイン表示切替（◧ / ◨）、前日／翌日（‹ / ›）、検索、ドラッグハンドル（⋮⋮）
- **アイコン＋文字**：下部ナビ（チャット／タスク／ボード／ノート）、左サイドバー、新規追加（＋ 追加）、Google でログイン（SSO）
- **文字必須**：状態バッジ（承認待ち／実行中／完了／失敗／認証停止）、破壊的操作（停止／無効にする／取消／却下）、接続確認、日付未指定
