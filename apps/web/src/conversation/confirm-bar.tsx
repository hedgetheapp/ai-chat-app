export interface ConfirmBarProps {
  readonly count: number;
  readonly onOpen: () => void;
}

/** 確認件数の表示だけを担い、押下時は呼び出し元の既存 onOpen に渡す。 */
export function ConfirmBar({ count, onOpen }: ConfirmBarProps) {
  if (!Number.isSafeInteger(count) || count <= 0) return null;

  return (
    <button
      type="button"
      className="cv-confirm-bar"
      aria-label={`確認事項が${count}件あります`}
      onClick={onOpen}
    >
      ● 確認：{count}件 ›
    </button>
  );
}
