import {
  BookOpen,
  Briefcase,
  CalendarDays,
  ClipboardList,
  Code,
  Folder,
  Globe,
  Heart,
  House,
  Landmark,
  Layers,
  Lightbulb,
  ListTodo,
  type LucideIcon,
  Mail,
  Map as MapIcon,
  Package,
  PenLine,
  Users,
} from "lucide-react";
import { useState } from "react";
import { type ProjectIconSettings, validProjectImage } from "./project-list-metadata";

type Preset = { id: string; label: string; Icon: LucideIcon; background: string; color: string };
const blue = { background: "#E6ECF5", color: "#416B9B" };
const green = { background: "#E2F0E7", color: "#46775D" };
const amber = { background: "#F9EEDB", color: "#966824" };
const rose = { background: "#F5E5E9", color: "#96566A" };
const violet = { background: "#EEE8F6", color: "#715A97" };
const neutral = { background: "#E9EDF0", color: "#5D6776" };

export const PROJECT_ICON_PRESETS: readonly Preset[] = [
  { id: "folder", label: "フォルダ", Icon: Folder, ...blue },
  { id: "briefcase", label: "仕事", Icon: Briefcase, ...neutral },
  { id: "calendar", label: "予定", Icon: CalendarDays, ...blue },
  { id: "clipboard", label: "記録", Icon: ClipboardList, ...green },
  { id: "code", label: "コード", Icon: Code, ...violet },
  { id: "book", label: "本", Icon: BookOpen, ...amber },
  { id: "globe", label: "世界", Icon: Globe, ...blue },
  { id: "heart", label: "健康", Icon: Heart, ...rose },
  { id: "house", label: "暮らし", Icon: House, ...green },
  { id: "landmark", label: "施設", Icon: Landmark, ...neutral },
  { id: "layers", label: "資料", Icon: Layers, ...violet },
  { id: "bulb", label: "アイデア", Icon: Lightbulb, ...amber },
  { id: "list", label: "タスク", Icon: ListTodo, ...green },
  { id: "mail", label: "連絡", Icon: Mail, ...blue },
  { id: "map", label: "地図", Icon: MapIcon, ...green },
  { id: "package", label: "成果物", Icon: Package, ...amber },
  { id: "pen", label: "執筆", Icon: PenLine, ...rose },
  { id: "users", label: "チーム", Icon: Users, ...violet },
];

export function ProjectIcon({
  settings,
  archived = false,
  mini = false,
}: {
  readonly settings: ProjectIconSettings;
  readonly archived?: boolean;
  readonly mini?: boolean;
}) {
  const preset =
    PROJECT_ICON_PRESETS.find((p) => p.id === settings.icon_preset_id) ?? PROJECT_ICON_PRESETS[0]!;
  const Icon = preset.Icon;
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const image =
    validProjectImage(settings.icon_image_data) && settings.icon_image_data !== failedImage
      ? settings.icon_image_data
      : null;
  const size = mini ? 28 : 24;
  return (
    <span
      aria-hidden="true"
      data-testid="project-icon"
      className="inline-flex shrink-0 items-center justify-center overflow-hidden"
      style={{
        width: size,
        height: size,
        borderRadius: mini ? 8 : 5.5,
        backgroundColor: preset.background,
        color: preset.color,
        filter: archived ? "grayscale(1)" : undefined,
        opacity: archived ? 0.65 : 1,
      }}
    >
      {image ? (
        <img
          src={image}
          alt=""
          width={size}
          height={size}
          className="size-full object-cover"
          onError={() => setFailedImage(image)}
        />
      ) : (
        <Icon
          size={mini ? 17 : 16}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </span>
  );
}
