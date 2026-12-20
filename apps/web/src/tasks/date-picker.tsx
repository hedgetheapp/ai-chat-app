import * as Popover from "@radix-ui/react-popover";
import { useEffect, useRef, useState } from "react";
import { DayPicker } from "react-day-picker";
import { ja } from "react-day-picker/locale";
import { label, midnightDelay, today } from "./store";
import type { Day } from "./types";

export function useTokyo() {
  const [day, set] = useState(today);
  useEffect(() => {
    let timer: number;
    function update() {
      clearTimeout(timer);
      set(today());
      timer = window.setTimeout(update, Math.max(5, midnightDelay() + 5));
    }
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    document.addEventListener("pointerdown", update, true);
    document.addEventListener("keydown", update, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
      document.removeEventListener("pointerdown", update, true);
      document.removeEventListener("keydown", update, true);
    };
  }, []);
  return day;
}
const date = (d: string) => new Date(d + "T12:00:00+09:00");
export function DatePicker({
  value,
  change,
  disabled = false,
  triggerClassName = "t25-control",
}: {
  value: Day;
  change: (d: string) => void;
  disabled?: boolean;
  triggerClassName?: string;
}) {
  const [open, set] = useState(false),
    clock = useTokyo();
  const start = date(value ?? clock);
  const [month, setMonth] = useState(start);
  const button = useRef<HTMLButtonElement>(null);
  const shiftYear = (by: number) => {
    const d = new Date(month);
    d.setUTCDate(1);
    d.setUTCFullYear(d.getUTCFullYear() + by);
    setMonth(d);
  };
  return (
    <Popover.Root
      open={open}
      onOpenChange={(v) => {
        if (v) setMonth(start);
        set(v);
      }}
    >
      <Popover.Trigger asChild>
        <button
          className={triggerClassName}
          type="button"
          ref={button}
          disabled={disabled}
          aria-label={"カレンダー：" + label(value)}
        >
          {value ? label(value) : "カレンダー"}
        </button>
      </Popover.Trigger>
      <Popover.Content
        data-task-calendar=""
        aria-label="日付を選択"
        className="t25-calendar rounded-[var(--radius-md)] bg-surface text-foreground border border-border shadow-lg"
        collisionPadding={8}
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          button.current?.focus();
        }}
      >
        <div className="flex justify-between gap-2">
          <button type="button" className="t25-control" onClick={() => shiftYear(-1)}>
            前年
          </button>
          <button type="button" className="t25-control" onClick={() => shiftYear(1)}>
            翌年
          </button>
        </div>
        <DayPicker
          mode="single"
          required
          locale={ja}
          timeZone="Asia/Tokyo"
          autoFocus
          selected={start}
          month={month}
          onMonthChange={(v) => setMonth(date(today(v)))}
          today={date(clock)}
          onSelect={(d) => {
            change(today(d));
            set(false);
          }}
          classNames={{
            nav: "flex justify-between",
            month_caption: "text-center font-semibold",
            button_next: "t25-control",
            button_previous: "t25-control",
            day_button: "t25-day",
            selected: "font-semibold bg-accent ring-1",
            today: "underline",
            month_grid: "w-full",
          }}
        />
      </Popover.Content>
    </Popover.Root>
  );
}
