import { type RefObject, type TextareaHTMLAttributes, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { readNoteIndex, type NoteIndex } from "../documents/note-index";
import { current, hits, insert, trigger, noteProjection, rawOffset, editorOffset, editNotes, changedRange, type NoteProjection, type NoteMeta, type NoteScope } from "../documents/note-reference";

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
  const model=useMemo(()=>noteProjection(value),[value]);
  const [ime,setIme]=useState<string|null>(null);
  const imeBase=useRef<{model:NoteProjection;a:number;b:number}|null>(null);
  const native=useRef<{raw:string;a:number;b:number}|null>(null);
  const mirror=useRef<HTMLDivElement>(null);
  const clip=useRef<HTMLDivElement>(null);
  const [selection,setSelection] = useState<{value:string; a:number; b:number} | null>(null);
  const [request,setRequest] = useState<Request | null>(null);
  const [index,setIndex] = useState(0);
  const choosing = useRef<AbortController | null>(null);
  const choiceAt=useRef<{el:HTMLTextAreaElement;text:string;a:number;b:number}|null>(null);
  const composing = useRef(false);
  const pendingCaret = useRef<{text:string;caret:number} | null>(null);
  const listId=useId();
  const live=useSyncExternalStore(scope?.subscribe ?? noSubscribe,scope?.isCurrent ?? never,never);
  const valid=live && current(scope,conversation);
  const q=valid && selection?.value===value ? trigger(value,selection.a,selection.b) : null;
  const start=q?.start ?? -1;
  const sample=(el:HTMLTextAreaElement,p=model) => {
    if (composing.current) return;
    // Chromium can emit a duplicate select event on the selection key itself.
    // Do not cancel the fresh lookup unless text, selection or target changed.
    const at=choiceAt.current;
    if(choosing.current && at && at.el===el && at.text===el.value && at.a===el.selectionStart && at.b===el.selectionEnd)return;
    choosing.current?.abort(); choosing.current=null;
    if(el.value!==p.text || p.runs.some(t=>el.selectionStart>t.start && el.selectionStart<t.end)) {setSelection(null);return;}
    setSelection({value:p.raw,a:rawOffset(p,el.selectionStart,"left"),b:rawOffset(p,el.selectionEnd,"right")});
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
    if (el && el===el.ownerDocument.activeElement && value===pending.text) el.setSelectionRange(editorOffset(model,pending.caret),editorOffset(model,pending.caret));
  },[editor,value,model]);
  const rows=q && request?.scope===scope && request?.start===start ? hits(request.rows,q.query) : [];
  const active=rows.length ? Math.min(index,rows.length-1) : 0;
  useEffect(()=>{
    if (rows.length) editor.current?.ownerDocument.getElementById(listId+"-"+active)?.scrollIntoView?.({block:"nearest"});
  },[active,rows.length,listId,editor]);
  const pick=async (id:string)=>{
    const el=editor.current;
    if (!el || !selection || !q || !current(scope,conversation) || choosing.current || !rows.some(r=>r.id===id)) return;
    const before=value, a=selection.a,b=selection.b;
    const ac=new AbortController(); choosing.current=ac;choiceAt.current={el,text:el.value,a:el.selectionStart,b:el.selectionEnd};
    try {
      const index=await readNoteIndex(scope,conversation,ac.signal);
      if (ac.signal.aborted || !current(scope,conversation) || editor.current!==el || composing.current ||
          el!==el.ownerDocument.activeElement || el.value!==model.text || rawOffset(model,el.selectionStart,'left')!==a || rawOffset(model,el.selectionEnd,'right')!==b) return;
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
  const commit=(next:{text:string;caret:number})=>{
    pendingCaret.current=next;
    if (!replaceDraft(value,next.text)) {pendingCaret.current=null;return false;}
    close();return true;
  };
  const deleteAtomic=(el:HTMLTextAreaElement,back:boolean)=>{
    let a=el.selectionStart,b=el.selectionEnd;
    if(a===b) {if(back)a=Math.max(0,a-1);else b=Math.min(model.text.length,b+1);}
    if(!model.runs.some(t=>a<t.end && b>t.start))return false;
    commit(editNotes(model,a,b,""));return true;
  };
  useLayoutEffect(()=>{
    const el=editor.current;if(!el)return;
    const before=(event:InputEvent)=>{
      if(el.readOnly || el.disabled || composing.current || event.isComposing || el.value!==model.text) return;
      const a=el.selectionStart,b=el.selectionEnd;
      native.current={raw:value,a,b};
      if(event.cancelable && (event.inputType==="deleteContentBackward" || event.inputType==="deleteContentForward")
        && deleteAtomic(el,event.inputType==="deleteContentBackward")) event.preventDefault();
    };
    el.addEventListener("beforeinput",before);
    return ()=>el.removeEventListener("beforeinput",before);
  });
  // The real textarea owns focus, selection, screen-reader text and IME.
  // A noninteractive layer paints only the rounded background of each label.
  useLayoutEffect(()=>{
    const el=editor.current,m=mirror.current,k=clip.current;if(!el || !m || !k)return;
    const sync=()=>{
      const s=getComputedStyle(el);
      for(const key of ["font","fontFamily","fontSize","fontWeight","fontStyle","fontVariant","lineHeight","letterSpacing","wordSpacing","textIndent","direction","textAlign","tabSize","padding","whiteSpace","wordBreak","overflowWrap"] as const)
        m.style[key]=s[key];
      k.style.left=el.clientLeft+"px";k.style.top=el.clientTop+"px";
      k.style.width=el.clientWidth+"px";k.style.height=el.clientHeight+"px";
      m.style.width=el.clientWidth+"px";m.style.transform="translate("+(-el.scrollLeft)+"px,"+(-el.scrollTop)+"px)";
    };
    if(model.runs.length && props.rows===1) {
      el.style.height="auto";el.style.height=Math.max(28,Math.min(el.scrollHeight,120))+"px";
    }
    sync();el.addEventListener("scroll",sync);
    const ro=typeof ResizeObserver==="undefined"?null:new ResizeObserver(sync);ro?.observe(el);
    return ()=>{el.removeEventListener("scroll",sync);ro?.disconnect();};
  },[model,editor,ime,props.rows]);
  const highlights=[];let offset=0;
  for(const t of model.runs) {
    highlights.push(model.text.slice(offset,t.start),<span key={t.rawStart} data-note-chip=""
      style={{borderRadius:"0.35em",backgroundColor:"rgba(88,140,220,.20)",boxDecorationBreak:"clone"}}>{model.text.slice(t.start,t.end)}</span>);
    offset=t.end;
  }
  highlights.push(model.text.slice(offset));
  return <>
    <div className="cv-note-popup" data-open={rows.length>0} aria-hidden={!rows.length}>
      {rows.length>0 && <ul id={listId} role="listbox" aria-label="ノート参照候補">
        {rows.map((r,i)=><li id={listId+"-"+i} key={r.id} role="option" aria-selected={i===active}
          onMouseDown={e=>e.preventDefault()} onClick={()=>void pick(r.id)}>{r.title}</li>)}
      </ul>}
    </div>
    <div className="relative min-w-0 flex-1" style={{position:"relative",minWidth:0}}>
    <textarea {...props} value={ime ?? model.text} ref={editor}
      style={{...props.style,display:"block"}}
      aria-autocomplete={valid?"list":undefined}
      aria-controls={rows.length?listId:undefined}
      aria-activedescendant={rows.length?listId+"-"+active:undefined}
      onChange={e=>{
        const el=e.currentTarget;
        if(imeBase.current){setIme(el.value);return;}
        if(!model.runs.length){props.onChange?.(e);sample(el,noteProjection(el.value));return;}
        const before=native.current;native.current=null;
        if(el.value===model.text)return;
        const d=changedRange(model.text,el.value,before?.raw===value?before.a:undefined,before?.raw===value?before.b:undefined);
        const next=editNotes(model,d.a,d.b,d.add);
        // For ordinary native edits use the existing onChange contract, even
        // when note lookup/CAS is disabled (e.g. a paused sender may still
        // edit its local draft). The owner synchronously reads target.value.
        let applied=false;
        if(props.onChange){
          const display=el.value, a=el.selectionStart, b=el.selectionEnd;
          try { el.value=next.text;props.onChange(e); }
          finally { el.value=display;el.setSelectionRange(a,b); }
          pendingCaret.current=next;applied=true;
        } else applied=commit(next);
        if(applied){
          const p=noteProjection(next.text);
          const caret=editorOffset(p,next.caret);
          setSelection({value:p.raw,a:rawOffset(p,caret,"left"),b:rawOffset(p,caret,"right")});
        }
      }}
      onSelect={e=>{props.onSelect?.(e);sample(e.currentTarget);}}
      onBlur={e=>{props.onBlur?.(e);close();}}
      onCompositionStart={e=>{
        composing.current=true;close();
        if(model.runs.length){
          imeBase.current={model,a:e.currentTarget.selectionStart,b:e.currentTarget.selectionEnd};
          setIme(e.currentTarget.value);
        }
        props.onCompositionStart?.(e);
      }}
      onCompositionEnd={e=>{
        const base=imeBase.current;imeBase.current=null;composing.current=false;setIme(null);
        props.onCompositionEnd?.(e);
        if(!base){sample(e.currentTarget);return;}
        if(value!==base.model.raw || e.currentTarget.value===base.model.text)return;
        const d=changedRange(base.model.text,e.currentTarget.value,base.a,base.b);
        commit(editNotes(base.model,d.a,d.b,d.add));
      }}
      onCopy={e=>{
        props.onCopy?.(e); const el=e.currentTarget;
        if(e.defaultPrevented || composing.current || el.selectionStart===el.selectionEnd || !model.runs.some(t=>el.selectionStart<t.end && el.selectionEnd>t.start))return;
        e.clipboardData.setData("text/plain",value.slice(rawOffset(model,el.selectionStart,"left"),rawOffset(model,el.selectionEnd,"right")));e.preventDefault();
      }}
      onCut={e=>{
        props.onCut?.(e); const el=e.currentTarget;
        if(e.defaultPrevented || composing.current || el.readOnly || el.disabled || el.selectionStart===el.selectionEnd || !model.runs.some(t=>el.selectionStart<t.end && el.selectionEnd>t.start))return;
        e.clipboardData.setData("text/plain",value.slice(rawOffset(model,el.selectionStart,"left"),rawOffset(model,el.selectionEnd,"right")));e.preventDefault();
        commit(editNotes(model,el.selectionStart,el.selectionEnd,""));
      }}
      onKeyDown={e=>{
        if (e.defaultPrevented || e.nativeEvent.isComposing || composing.current || e.keyCode===229 ||
            e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {props.onKeyDown?.(e);return;}
        if (!e.currentTarget.readOnly && !e.currentTarget.disabled && (e.key==="Backspace" || e.key==="Delete") && deleteAtomic(e.currentTarget,e.key==="Backspace")) {
          e.preventDefault();return;
        }
        if (e.key==="Escape" && q) {e.preventDefault();close();return;}
        if (!rows.length) {props.onKeyDown?.(e);return;}
        if (e.key==="ArrowDown" || e.key==="ArrowUp") {
          e.preventDefault();setIndex((active+(e.key==="ArrowDown"?1:-1)+rows.length)%rows.length);return;
        }
        if (e.key==="Enter" || e.key==="Tab") {e.preventDefault();e.stopPropagation();const row=rows[active];if (row) void pick(row.id);return;}
        props.onKeyDown?.(e);
      }}/>
    <div aria-hidden="true" ref={clip} style={{position:"absolute",overflow:"hidden",pointerEvents:"none",userSelect:"none",visibility:ime!==null?"hidden":undefined}}><div ref={mirror} style={{boxSizing:"border-box",color:"transparent"}}>{highlights}</div></div>
    </div>
  </>;
}
