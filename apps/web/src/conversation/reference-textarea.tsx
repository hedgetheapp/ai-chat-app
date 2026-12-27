import { type RefObject, type TextareaHTMLAttributes, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { readNoteIndex, type NoteIndex } from "../documents/note-index";
import { current, hits, insert, trigger, type NoteMeta, type NoteScope } from "../documents/note-reference";

const never = () => false;
const noSubscribe = () => () => {};
interface Props extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  editor: RefObject<HTMLTextAreaElement | null>;
  conversation: string;
  scope?: NoteScope;
  onIndex?: (value:NoteIndex)=>void;
  value: string;
  replaceDraft: (before: string, after: string) => boolean;
}
type Request = {scope: NoteScope; start: number; rows: readonly NoteMeta[]};
export function ReferenceTextArea({editor,conversation,scope,value,replaceDraft,onIndex,...props}:Props) {
  const [selection,setSelection] = useState<{value:string; a:number; b:number} | null>(null);
  const [request,setRequest] = useState<Request | null>(null);
  const [index,setIndex] = useState(0);
  const choosing = useRef<AbortController | null>(null);
  const composing = useRef(false);
  const pendingCaret = useRef<{text:string;caret:number} | null>(null);
  const listId=useId();
  const live=useSyncExternalStore(scope?.subscribe ?? noSubscribe,scope?.isCurrent ?? never,never);
  const valid=live && current(scope,conversation);
  const q=valid && selection?.value===value ? trigger(value,selection.a,selection.b) : null;
  const start=q?.start ?? -1;
  const sample=(el:HTMLTextAreaElement) => {
    if (composing.current) return;
    choosing.current?.abort(); choosing.current=null;
    setSelection({value:el.value,a:el.selectionStart,b:el.selectionEnd});
    setIndex(0);
  };
  const close=()=>{choosing.current?.abort();choosing.current=null;setSelection(null);setIndex(0);};
  useEffect(()=>{
    setRequest(null);
    if (start<0 || !valid || !scope || !current(scope,conversation)) return;
    const ac=new AbortController();
    void readNoteIndex(scope,conversation,ac.signal).then(index=>{
      if (!ac.signal.aborted && index && current(scope,conversation)) {
        setRequest({scope,start,rows:index.notes});
      }
    }).catch(()=>{if(!ac.signal.aborted) setRequest(null);});
    return ()=>ac.abort();
  },[scope,conversation,start,valid]);
  useLayoutEffect(()=>()=>{choosing.current?.abort();},[scope,conversation]);
  useLayoutEffect(()=>{
    const pending=pendingCaret.current;
    if (!pending) return;
    pendingCaret.current=null;
    const el=editor.current;
    if (el && el===el.ownerDocument.activeElement && value===pending.text) el.setSelectionRange(pending.caret,pending.caret);
  },[editor,value]);
  const rows=q && request?.scope===scope && request?.start===start ? hits(request.rows,q.query) : [];
  const active=rows.length ? Math.min(index,rows.length-1) : 0;
  useEffect(()=>{
    if (rows.length) editor.current?.ownerDocument.getElementById(listId+"-"+active)?.scrollIntoView?.({block:"nearest"});
  },[active,rows.length,listId,editor]);
  const pick=async (id:string)=>{
    const el=editor.current;
    if (!el || !selection || !q || !current(scope,conversation) || choosing.current || !rows.some(r=>r.id===id)) return;
    const before=value, a=selection.a,b=selection.b;
    const ac=new AbortController(); choosing.current=ac;
    try {
      const index=await readNoteIndex(scope,conversation,ac.signal);
      if (ac.signal.aborted || !current(scope,conversation) || editor.current!==el || composing.current ||
          el!==el.ownerDocument.activeElement || el.value!==before || el.selectionStart!==a || el.selectionEnd!==b) return;
      const fresh=index && hits(index.notes,q.query).find(r=>r.id===id);
      if (!fresh) {close();return;}
      const next=insert(before,a,b,fresh);
      if (next) {
        pendingCaret.current=next;
        if (!replaceDraft(before,next.text)) pendingCaret.current=null;
        else if (index && current(scope,conversation)) onIndex?.(index);
      }
      close();
    } catch { if (!ac.signal.aborted) close(); }
    finally { if(choosing.current===ac) choosing.current=null; }
  };
  return <>
    <div className="cv-note-popup" data-open={rows.length>0} aria-hidden={!rows.length}>
      {rows.length>0 && <ul id={listId} role="listbox" aria-label="ノート参照候補">
        {rows.map((r,i)=><li id={listId+"-"+i} key={r.id} role="option" aria-selected={i===active}
          onMouseDown={e=>e.preventDefault()} onClick={()=>void pick(r.id)}>{r.title}</li>)}
      </ul>}
    </div>
    <textarea {...props} value={value} ref={editor}
      aria-autocomplete={valid?"list":undefined}
      aria-controls={rows.length?listId:undefined}
      aria-activedescendant={rows.length?listId+"-"+active:undefined}
      onChange={e=>{props.onChange?.(e);sample(e.currentTarget);}}
      onSelect={e=>{props.onSelect?.(e);sample(e.currentTarget);}}
      onBlur={e=>{props.onBlur?.(e);close();}}
      onCompositionStart={e=>{composing.current=true;close();props.onCompositionStart?.(e);}}
      onCompositionEnd={e=>{composing.current=false;props.onCompositionEnd?.(e);sample(e.currentTarget);}}
      onKeyDown={e=>{
        if (e.defaultPrevented || e.nativeEvent.isComposing || composing.current || e.keyCode===229 ||
            e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {props.onKeyDown?.(e);return;}
        if (e.key==="Escape" && q) {e.preventDefault();close();return;}
        if (!rows.length) {props.onKeyDown?.(e);return;}
        if (e.key==="ArrowDown" || e.key==="ArrowUp") {
          e.preventDefault();setIndex((active+(e.key==="ArrowDown"?1:-1)+rows.length)%rows.length);return;
        }
        if (e.key==="Enter" || e.key==="Tab") {e.preventDefault();e.stopPropagation();const row=rows[active];if (row) void pick(row.id);return;}
        props.onKeyDown?.(e);
      }}/>
  </>;
}
