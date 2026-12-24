import {useRef} from 'react';
import {Link} from '@tanstack/react-router';
import {useModalDialog} from '../components/ui/use-modal-dialog';
import {ThreadCardDetail} from './thread-card-detail';
import {ThreadIndex} from './thread-index';
import {useThreadWorkspace} from './thread-workspace';

export function ThreadPanels({project,mobile=false,onExit}:{project:string|null;mobile?:boolean;onExit?:()=>void}){
 const c=useThreadWorkspace(),ref=useRef<HTMLDivElement>(null);
 useModalDialog({open:mobile,containerRef:ref,onClose:()=>{c?.close();onExit?.()}});
 if(!c)return null;
 return <div ref={ref} className={'g3-panel'+(mobile?' g3-sheet':'')} role={mobile?'dialog':undefined} aria-modal={mobile||undefined} aria-label="スレッドパネル">
  <div className="g3-choices" role="group" aria-label="パネル">{(['thread','list','board'] as const).map((k,i)=><button type="button" key={k} aria-pressed={c.tab===k} onClick={()=>c.setTab(k)}>{['スレッド','スレッド一覧','ボード'][i]}</button>)}{mobile&&<button type="button" onClick={()=>{c.close();onExit?.()}}>閉じる</button>}</div>
  {c.tab==='list'?<ThreadIndex key={project??''} origin="chat" project={project}/>:c.tab==='board'?(project?<Link to="/projects/$projectId" params={{projectId:project}} search={{tab:'board'}} onClick={()=>{c.close();onExit?.()}}>プロジェクトのボードを開く</Link>:<p>ボードはプロジェクトを選ぶと開けます。</p>):null}
  <div ref={c.setHost} className="g3-host" hidden={c.tab!=='thread'}>{c.tab==='thread'&&(c.target?.kind==='card'?<ThreadCardDetail key={c.target.ref.id} target={c.target.ref} onClose={()=>{c.close();onExit?.()}}/>:!c.target?<p>開くスレッドを選んでください。</p>:null)}</div>
 </div>;
}
