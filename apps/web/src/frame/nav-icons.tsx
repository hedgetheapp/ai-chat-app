import {
  ChevronDown,
  Folder,
  ListChecks,
  MessageSquare,
  Settings,
  SquareKanban,
} from "lucide-react";
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

export function ChatBubbleIcon(props: IconProps) {
  return <MessageSquare aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function BoardIcon(props: IconProps) {
  return <SquareKanban aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function FolderIcon(props: IconProps) {
  return <Folder aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function ChecklistIcon(props: IconProps) {
  return <ListChecks aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function SettingsIcon(props: IconProps) {
  return <Settings aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function ChevronDownIcon(props: IconProps) {
  return <ChevronDown aria-hidden="true" strokeWidth={1.75} {...props} />;
}
