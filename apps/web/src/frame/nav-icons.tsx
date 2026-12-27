import { MessageSquare, SquareKanban } from "lucide-react";
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

export function ChatBubbleIcon(props: IconProps) {
  return <MessageSquare aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function BoardIcon(props: IconProps) {
  return <SquareKanban aria-hidden="true" strokeWidth={1.75} {...props} />;
}

export function FolderIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.75 5.5A1.75 1.75 0 0 1 4.5 3.75h3.1c.46 0 .9.22 1.18.58l.94 1.17c.28.36.72.58 1.18.58h4.6a1.75 1.75 0 0 1 1.75 1.75v6.42A1.75 1.75 0 0 1 15.5 16H4.5a1.75 1.75 0 0 1-1.75-1.75V5.5Z" />
    </svg>
  );
}

export function ChecklistIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M3.5 5.5 5 7l2.5-2.5M10 6h6.5M3.5 10.5 5 12l2.5-2.5M10 11h6.5M3.5 15.5 5 17l2.5-2.5M10 16h6.5" />
    </svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="10" cy="10" r="2.75" />
      <path d="M10 2.75v1.5M10 15.75v1.5M4.87 4.87l1.06 1.06M14.07 14.07l1.06 1.06M2.75 10h1.5M15.75 10h1.5M4.87 15.13l1.06-1.06M14.07 5.93l1.06-1.06" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="m5.5 7.5 4.5 4.5 4.5-4.5" />
    </svg>
  );
}
