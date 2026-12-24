import {createContext,useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {fetchMembers} from './api';
import type {ConversationMember} from './types';
import {requestIndex,type ThreadCard,type ThreadRef} from './thread-index-model';

export type PanelTab='thread'|'list'|'board';
type Target={kind:'card';ref:ThreadRef}|{kind:'origin';ref:ThreadRef;owner:symbol;dismiss:()=>void};
type Workspace={
 tab:PanelTab;setTab:(t:PanelTab)=>void;target:Target|null;open:(t:Target)=>void;release:(id:symbol)=>void;close:()=>void;
 host:HTMLDivElement|null;setHost:(e:HTMLDivElement|null)=>void;
 rows:ThreadCard[]|null;members:ConversationMember[];error:string|null;reload:()=>void;
};
const Context=createContext<Workspace|null>(null);
export const useThreadWorkspace=()=>useContext(Context);
export function ThreadWorkspace({children}:{children:ReactNode}){
 const [tab,setTab]=useState<PanelTab>('list'),[target,setTarget]=useState<Target|null>(null);
 const ref=useRef<Target|null>(null);
 const [host,setHost]=useState<HTMLDivElement|null>(null);
 const [rows,setRows]=useState<ThreadCard[]|null>(null),[members,setMembers]=useState<ConversationMember[]>([]);
 const [error,setError]=useState<string|null>(null),[seq,setSeq]=useState(0);
 const reload=useCallback(()=>setSeq(n=>n+1),[]);
 useEffect(()=>{
   const ac=new AbortController();let timer:number|undefined;
   const read=async()=>{
     try {const next=await requestIndex(ac.signal);if(!ac.signal.aborted){setRows(next);setError(null)}}
     catch(e){if(!ac.signal.aborted){setRows(null);setError(e instanceof Error?e.message:'取得失敗')}}
     finally{if(!ac.signal.aborted)timer=window.setTimeout(read,30000)}
   };
   void read(); void fetchMembers(true,ac.signal).then(m=>{if(!ac.signal.aborted)setMembers([...m])},()=>{if(!ac.signal.aborted)setMembers([])});
   return()=>{ac.abort();window.clearTimeout(timer)};
 },[seq]);
 const close=useCallback(()=>{const old=ref.current;ref.current=null;setTarget(null);if(old?.kind==='origin')old.dismiss()},[]);
 const open=useCallback((t:Target)=>{
   const old=ref.current;
   ref.current=t;setTarget(t);setTab('thread');
   if(old?.kind==='origin' && (t.kind!=='origin'||old.owner!==t.owner))old.dismiss();
 },[]);
 const release=useCallback((id:symbol)=>{if(ref.current?.kind==='origin'&&ref.current.owner===id){ref.current=null;setTarget(null)}},[]);
 const v=useMemo(()=>({tab,setTab,target,open,release,close,host,setHost,rows,members,error,reload}),[tab,target,open,release,close,host,rows,members,error,reload]);
 return <Context.Provider value={v}>{children}</Context.Provider>
}

/** Moves the original pane, not a clone: there is only one editor/sync session. */
export function ThreadHandoff({thread,visible,dismiss,children}:{thread:ThreadRef;visible:boolean;dismiss:()=>void;children:ReactNode}){
 const c=useThreadWorkspace(),owner=useRef(Symbol('origin')),callback=useRef(dismiss);
 useLayoutEffect(()=>{callback.current=dismiss},[dismiss]);
 const {id,parent_id,root_id,project_id}=thread, open=c?.open,release=c?.release;
 useLayoutEffect(()=>{
   if(!visible||!open||!release)return;
   const token=owner.current;
   open({kind:'origin',ref:{id,parent_id,root_id,project_id},owner:token,dismiss:()=>callback.current()});
   return ()=>release(token);
 },[visible,id,parent_id,root_id,project_id,open,release]);
 return c?.target?.kind==='origin'&&c.target.owner===owner.current&&c.tab==='thread'&&visible&&c.host?
  createPortal(<div className="g3-detail" data-g3-parent={parent_id} data-g3-thread={id}>{children}</div>,c.host):null;
}
