import { useEffect, useRef, useState } from "react";
import { PROJECT_ICON_PRESETS, ProjectIcon } from "./project-icon-presets";
import { type ProjectIconSettings, prepareProjectImage } from "./project-list-metadata";
import type { ProjectSummary } from "./projects-context";

export function ProjectIconEditor({
  project,
  busy,
  onSave,
  onClose,
}: {
  readonly project: ProjectSummary;
  readonly busy: boolean;
  readonly onSave: (settings: ProjectIconSettings) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [settings, setSettings] = useState<ProjectIconSettings>({
    icon_preset_id: project.icon_preset_id ?? null,
    icon_image_data: project.icon_image_data ?? null,
  });
  const [converting, setConverting] = useState(false);
  const [failure, setFailure] = useState(false);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    firstRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);
  const disabled = busy || converting;
  async function chooseFile(file: File) {
    setFailure(false);
    setConverting(true);
    try {
      const result = await prepareProjectImage(file);
      if (mounted.current) setSettings({ ...settings, icon_image_data: result });
    } catch {
      if (mounted.current) setFailure(true);
    } finally {
      if (mounted.current) setConverting(false);
    }
  }

  return (
    <section
      role="dialog"
      aria-label="プロジェクトアイコン変更"
      className="rounded-md border border-border bg-surface p-2.5"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !disabled) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold">
        <ProjectIcon settings={settings} /> <span className="truncate">{project.name}</span>
      </h3>
      <button
        ref={firstRef}
        type="button"
        disabled={disabled}
        aria-pressed={!settings.icon_preset_id && !settings.icon_image_data}
        className="mb-2 rounded px-2 py-1 text-xs hover:bg-[#E6ECF5]"
        onClick={() => setSettings({ icon_preset_id: null, icon_image_data: null })}
      >
        既定フォルダ
      </button>
      <div className="grid grid-cols-6 gap-1">
        {PROJECT_ICON_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            title={preset.label}
            aria-label={preset.label}
            aria-pressed={
              settings.icon_image_data === null && settings.icon_preset_id === preset.id
            }
            disabled={disabled}
            className="flex min-h-9 items-center justify-center rounded hover:bg-[#E6ECF5] aria-pressed:bg-[#E6ECF5]"
            onClick={() => setSettings({ icon_preset_id: preset.id, icon_image_data: null })}
          >
            <ProjectIcon settings={{ icon_preset_id: preset.id, icon_image_data: null }} />
          </button>
        ))}
      </div>
      <label className="my-2 block text-xs">
        カスタム画像（PNG / JPEG / WebP）
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          disabled={disabled}
          className="mt-1 block w-full text-xs"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void chooseFile(file);
          }}
        />
      </label>
      {converting && (
        <p role="status" className="text-xs">
          画像加工中…
        </p>
      )}
      {failure && (
        <p role="alert" className="text-xs text-destructive">
          画像を加工できませんでした。
        </p>
      )}
      <div className="mt-2 flex justify-end gap-2 text-xs">
        <button type="button" disabled={disabled} onClick={onClose} className="rounded px-2 py-1">
          取消
        </button>
        <button
          type="button"
          disabled={disabled}
          className="rounded bg-[#E6ECF5] px-2 py-1 font-medium"
          onClick={() => {
            void onSave(settings).then((saved) => {
              if (saved && mounted.current) onClose();
            });
          }}
        >
          保存
        </button>
      </div>
    </section>
  );
}
