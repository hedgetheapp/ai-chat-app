import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {ThreadIndex} from './thread-index';
import {ThreadPanels} from './thread-panels';
import {ThreadHandoff,ThreadWorkspace} from './thread-workspace';
import {affiliation,groupCards,initialScope,parseIndex,type ThreadCard} from './thread-index-model';
vi.mock('./thread-card-detail',()=>({ThreadCardDetail:({target}:{target:{id:string}})=><div data-testid="opened">{target.id}</div>}));
const rows:ThreadCard[]=[['main','approval'],['project','complete'],['project','running']].map(([kind,state],i)=>({
 id:'t'+i,parent_id:kind,root_id:'r'+i,title:'T'+i,project_id:kind==='main'?null:'p',project_name:kind==='main'?null:'P',
 is_archived:0,replies:1,updated:'2026-01-01T01:00:00Z',excerpt:'Public',sender_type:'user',sender_member_id:null,
 actors:['user'],started_at:null,state:state as ThreadCard['state'],
}));
beforeEach(()=>{vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>Response.json(String(input).includes('members')?{members:[]}:{version:1,as_of:'2026-01-01T01:00:00Z',items:rows})));});
afterEach(()=>{cleanup();vi.unstubAllGlobals()});
it('main is not all; approval is an active subset; complete is disjoint',()=>{
 expect(initialScope('nav')).toBe('all');expect(initialScope('chat')).toBe('chat');
 expect(groupCards(rows,'chat',null).active.map(r=>r.id)).toEqual(['t0']);
 const groups=groupCards(rows,'all',null);expect(groups.active.length).toBe(2);expect(groups.approval.length).toBe(1);expect(groups.complete.map(r=>r.id)).toEqual(['t1']);
 expect(affiliation(rows[0]!)).toBe('# メイン会話');
 expect(()=>parseIndex({version:1,as_of:'2026-01-01T00:00:00Z',items:[rows[0],rows[0]]})).toThrow();
});
it('entry from chat: switch to global, confirm source, completed tab and card opens exact target',async()=>{
 render(<ThreadWorkspace><ThreadIndex origin="chat" project="p"/><ThreadPanels project="p"/></ThreadWorkspace>);
 const list=screen.getAllByRole('region',{name:'全スレッド一覧'})[0]!;
 expect(await within(list).findByText('T2')).toBeTruthy();
 expect(within(list).queryByText('# P')).toBeNull();
 fireEvent.click(within(list).getByRole('button',{name:'全チャット'}));
 expect(within(list).getByText('# メイン会話')).toBeTruthy();
 fireEvent.click(within(list).getByRole('button',{name:'✓ 完了スレッド 1'}));
 expect(within(list).queryByText('T0')).toBeNull();
 fireEvent.click(within(list).getByText('T1').closest('button')!);
 expect((await screen.findByTestId('opened')).textContent).toBe('t1');
});
describe.each([false,true])('dedicated host mobile=%s',mobile=>{
 it('only one editor and not in the message column',async()=>{
   render(<ThreadWorkspace><main aria-label="会話"><ThreadHandoff visible thread={{id:'t',root_id:'r',parent_id:'main',project_id:null}} dismiss={()=>{}}><textarea aria-label="スレッド入力"/></ThreadHandoff></main><ThreadPanels mobile={mobile} project={null}/></ThreadWorkspace>);
   const ed=await screen.findByRole('textbox',{name:'スレッド入力'});
   expect(within(screen.getByRole('main')).queryByRole('textbox')).toBeNull();
   expect(ed.closest('.g3-host')).not.toBeNull();expect(screen.getAllByRole('textbox')).toHaveLength(1);
   expect(Boolean(ed.closest('[role="dialog"]'))).toBe(mobile);
 });
});
