import {
  type Announcements,
  closestCenter,
  DndContext,
  KeyboardSensor,
  MouseSensor,
  PointerSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { type Adjacent, position } from "./store";

type Row = { id: string; title: string; status?: string };
type Props<T extends Row> = {
  rows: readonly T[];
  disabled: boolean;
  settling?: boolean;
  taskCards?: boolean;
  resolveMove?: (key: string, to: number) => Adjacent | null;
  onGrab: (owner: symbol) => boolean;
  onCancel: (owner: symbol) => void;
  onCommit: (move: Adjacent, owner?: symbol) => void;
  children: (row: T) => ReactNode;
};
export const directionAt = (index: number, size: number, by: number) =>
  index + by < 0 || index + by >= size ? -by : by;
function Item({
  taskCards,
  row,
  index,
  size,
  line,
  active,
  released,
  disabled,
  move,
  children,
}: {
  row: Row;
  taskCards: boolean;
  index: number;
  size: number;
  line: "top" | "bottom" | null;
  active: boolean;
  released: boolean;
  disabled: boolean;
  move: (by: number) => void;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({
      id: row.id,
      ...(taskCards
        ? {
            transition: {
              duration: active || released ? 140 : 160,
              easing: "cubic-bezier(0.2, 0, 0, 1)",
            },
          }
        : {}),
      disabled,
    });
  return (
    <li
      ref={setNodeRef}
      data-task-id={row.id}
      data-state={row.status}
      data-lifted={(taskCards && active) || undefined}
      style={
        taskCards
          ? {
              transform: CSS.Transform.toString(transform),
              transition: [
                transition,
                "box-shadow 140ms var(--t33-ease)",
                "background-color var(--t33-state-ms, 120ms) var(--t33-ease)",
              ]
                .filter(Boolean)
                .join(", "),
            }
          : undefined
      }
      tabIndex={-1}
      data-line={line}
      className={
        taskCards
          ? "t25-row"
          : "t25-row border-border " + (active ? "bg-background ring-2 ring-accent" : "bg-surface")
      }
    >
      <div className="t25-main">{children}</div>
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={row.title + "を並び替え"}
        data-grip=""
        className="t25-grip"
        disabled={disabled}
      >
        {taskCards ? <GripVertical size={16} aria-hidden="true" /> : "⋮⋮"}
      </button>
      <div className="t25-steps">
        {([-1, 1] as const).map((by) => (
          <button
            type="button"
            className="t25-step"
            key={by}
            data-step={by}
            disabled={disabled || index + by < 0 || index + by >= size}
            aria-label={row.title + (by < 0 ? "を上へ移動" : "を下へ移動")}
            onClick={() => move(by)}
          >
            {by < 0 ? (
              <ArrowUp size={14} aria-hidden="true" />
            ) : (
              <ArrowDown size={14} aria-hidden="true" />
            )}
          </button>
        ))}
      </div>
    </li>
  );
}
export function SortableList<T extends Row>({
  rows,
  disabled,
  settling = false,
  taskCards = false,
  resolveMove,
  onGrab,
  onCancel,
  onCommit,
  children,
}: Props<T>) {
  const mouse = useSensor(MouseSensor, { activationConstraint: { distance: 6 } });
  const touch = useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 6 } });
  const pointer = useSensor(PointerSensor, { activationConstraint: { distance: 6 } });
  const sensors = useSensors(
    taskCards ? mouse : pointer,
    taskCards ? touch : undefined,
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const container = useRef<HTMLOListElement>(null),
    pending = useRef<{ key: string; by: number } | null>(null);
  const [drag, setDrag] = useState<{ key: string; over: string | null } | null>(null),
    grabbed = useRef<symbol | null>(null);
  const [released, setReleased] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!released) return;
    const timer = window.setTimeout(() => setReleased(null), 140);
    return () => window.clearTimeout(timer);
  }, [released]);
  const ids = rows.map((row) => row.id);
  const say = (id: string | number, over: string | number | null) => {
    const name = rows.find((r) => r.id === id)?.title ?? "タスク",
      idx = ids.indexOf(String(over));
    return !over || idx < 0
      ? name + "、一覧の外"
      : name + "、" + rows.length + "件中" + (idx + 1) + "番目";
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) => say(active.id, active.id) + "を選びました",
    onDragOver: ({ active, over }) => say(active.id, over?.id ?? null),
    onDragEnd: ({ active, over }) =>
      over ? say(active.id, over.id) + "へ移動" : "移動を取り消しました",
    onDragCancel: () => "移動を取り消しました",
  };
  useLayoutEffect(() => {
    const focus = pending.current;
    if (!focus || settling || drag) return;
    pending.current = null;
    const list = container.current;
    const i = ids.indexOf(focus.key);
    const li = i < 0 ? null : list?.children.item(i);
    const selector =
      focus.by === 0
        ? "[data-grip]:enabled"
        : '[data-step="' + directionAt(i, rows.length, focus.by) + '"]:enabled';
    const control = disabled ? null : li?.querySelector<HTMLElement>(selector);
    (control ?? (li instanceof HTMLElement ? li : list))?.focus({ preventScroll: true });
  }, [disabled, drag, ids, rows.length, settling]);
  const commit = (key: string, to: number, by: number, owner?: symbol) => {
    const p = resolveMove ? resolveMove(key, to) : position(rows, key, to);
    if (!p) {
      if (owner) onCancel(owner);
      return;
    }
    pending.current = { key, by };
    onCommit(p, owner);
  };
  const cancel = () => {
    if (taskCards && drag) setReleased(drag.key);
    setDrag(null);
    const owner = grabbed.current;
    grabbed.current = null;
    if (owner) onCancel(owner);
  };
  return (
    <DndContext
      autoScroll
      sensors={sensors}
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: "スペースで掴み、上下矢印で移動、スペースかEnterで確定、Escapeで取消",
        },
      }}
      collisionDetection={(args) =>
        args.pointerCoordinates ? pointerWithin(args) : closestCenter(args)
      }
      onDragStart={({ active }) => {
        setReleased(null);
        const owner = Symbol();
        grabbed.current = onGrab(owner) ? owner : null;
        if (grabbed.current) setDrag({ key: String(active.id), over: String(active.id) });
      }}
      onDragOver={({ over }) =>
        setDrag((prev) => prev && { ...prev, over: over ? String(over.id) : null })
      }
      onDragCancel={cancel}
      onDragEnd={({ active, over }) => {
        const owner = grabbed.current;
        if (!owner || !over) {
          cancel();
          return;
        }
        grabbed.current = null;
        if (taskCards) setReleased(String(active.id));
        setDrag(null);
        commit(String(active.id), ids.indexOf(String(over.id)), 0, owner);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ol ref={container} tabIndex={-1}>
          {rows.map((row, i) => (
            <Item
              taskCards={taskCards}
              key={row.id}
              row={row}
              index={i}
              size={rows.length}
              disabled={disabled && !drag}
              active={drag?.key === row.id}
              released={released === row.id}
              line={
                drag?.over === row.id && drag.key !== row.id
                  ? ids.indexOf(drag.key) > i
                    ? "top"
                    : "bottom"
                  : null
              }
              move={(by) => {
                if (!disabled && !drag) commit(row.id, i + by, by);
              }}
            >
              {children(row)}
            </Item>
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}
