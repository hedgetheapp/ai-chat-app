// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentList } from "../documents/document-list-screen";
import { NotesWorkspace } from "../documents/notes-workspace";
import { CompanionNotes } from "./companion-notes";
const f = vi.hoisted(() => ({
  ids: [] as string[], mode: "ok", canReplace: true, nav: vi.fn(), posts: vi.fn(),
  shellGo: null as null | (() => boolean | Promise<boolean>),
  waiting: null as null | (() => void), defer: false,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({children, to:_to, params:_params, search:_search, ...attrs}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {to:string;params?:unknown;search?:unknown}) => <a {...attrs}>{children}</a>,
  useNavigate: () => f.nav, useSearch: () => ({}),
  useLocation: ({select}: {select:(s:{hash:string})=>string}) => select({hash:""}),
  useBlocker: ({shouldBlockFn}:{shouldBlockFn:()=> boolean | Promise<boolean>}) => { f.shellGo = shouldBlockFn; },
}));
vi.mock("../documents/documents-api", async (imp) => {
  const m = await imp<typeof import("../documents/documents-api")>();
  const { Refusal } = await import("../tasks/api");
  const row = (id:string) => ({
    id, title:id, revision:1, project_id:"p", doc_kind:"project_note", doc_status:"draft",
    is_favorite:0, is_pinned_context:0, updated_at:"2026-12-28T00:00:00Z", content_md:"",
  });
  return {...m,
    createDocumentListUpdates: () => ({
      read: (request:()=>unknown) => request(),
      listen: (w:Window, cb:()=>unknown) => { w.addEventListener("notes:document-updated",cb); return () => w.removeEventListener("notes:document-updated",cb); },
    }),
    listing: async() => f.ids.map(row),
    write: async(_path:string, _method:string, data:unknown) => {
      f.posts(data);
      if (f.defer) await new Promise<void>(r => { f.waiting = r; });
      if (f.mode === "refusal") throw Object.assign(Object.create(Refusal.prototype),{code:"forbidden"});
      if (f.mode === "unknown") throw Error("offline");
      if (f.mode !== "omitted") f.ids.push("new");
      return row("new");
    },
  };
});
vi.mock("../documents/document-editor",()=>({
  Editor: ({title,update}:{title:string;update:(t:string,b:string)=>void}) => <input aria-label="作成タイトル" value={title} onChange={e=>update(e.currentTarget.value,"")} />,
}));
vi.mock("../documents/document-detail-screen",()=>({
  DocumentDetail: ({id,registerPanelControl,registerCentralControl,panelProof,readScope}:{
    id:string; registerPanelControl?: (id:string,x:any)=>void; registerCentralControl?:(id:string,x:any)=>void;
    panelProof?:{ready:()=>void};readScope:{ displayAllowed:boolean }
  })=>{
    const [draft,setDraft]=useState(id);
    const reg=registerPanelControl ?? registerCentralControl;
    useLayoutEffect(()=>{reg?.(id,{canReplace:()=>f.canReplace,canMove:()=>f.canReplace,requestLeave:()=>false});return ()=>reg?.(id,null);},[reg,id]);
    useEffect(()=>{ if(readScope.displayAllowed)panelProof?.ready(); },[readScope.displayAllowed,panelProof]);
    return readScope.displayAllowed ? <input className="s18-heading-title" aria-label={"本文 "+id} value={draft} onChange={e=>setDraft(e.currentTarget.value)}/> : null;
  }
}));
vi.mock("../documents/note-move",()=>({ useNoteSource:()=>()=>({}), NoteGrip:()=>null }));
vi.mock("../components/ui/use-modal-dialog",()=>({useModalDialog:()=>{}}));
vi.mock("../windows/close-confirm-dialog",()=>({CloseConfirmDialog:()=>null}));
vi.mock("../frame/unsaved-changes-context",()=>({useRegisterUnsavedChanges:()=>{}}));
const scope = {project:"p",conversation:"c",locked:false};
type Surface="center" | "panel" | "route";
function mount(side:Surface) {
  if (side==="center") return render(<NotesWorkspace scope={scope}/>);
  if(side==="panel") return render(<CompanionNotes {...{onOpenCreateArea: () => f.nav("legacy-create-area")}} scope={scope} choices={new Map()}/>);
  return render(<DocumentList project="p"/>);
}
async function create(side: Surface) {
  if(side==="panel") {
    fireEvent.click(screen.getByRole("button",{name:"ノート一覧を開く"}));
    const d=await screen.findByRole("dialog");
    fireEvent.click(await within(d).findByRole("button",{name:/新規/}));
  } else {
    const b=await screen.findByRole("button",{name:"新規ノートを作成"});
    if(side==="center") await screen.findByLabelText("本文 old");
    fireEvent.click(b);
  }
  const input=await screen.findByRole("textbox",{name:"作成タイトル"});
  fireEvent.change(input,{target:{value:"test"}});
  fireEvent.click(screen.getByRole("button",{name:"保存"}));
}
beforeEach(()=>{f.ids=["old"];f.mode="ok";f.nav.mockReset();f.posts.mockReset();f.canReplace=true;f.shellGo=null;f.waiting=null;f.defer=false;});
afterEach(cleanup);
describe("作成の実入口、隔離されたHTTP・編集所有者",()=>{
  it("中央は新しいIDを中央に表示して狭幅の編集面を選ぶ",async()=>{
    const {container}=mount("center"); await create("center");
    expect((await screen.findByLabelText("本文 new")).closest("[hidden]")).toBeNull();
    expect(container.querySelector(".central-notes")?.getAttribute("data-narrow-pane")).toBe("editor");
    expect(f.nav).not.toHaveBeenCalled(); expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it("右ドロワーから同面の新規編集へ移りタイトルにフォーカス",async()=>{
    mount("panel"); await screen.findByLabelText("本文 old"); await create("panel");
    const input=await screen.findByLabelText("本文 new");
    expect(screen.queryByRole("dialog")).toBeNull(); await waitFor(()=>expect(document.activeElement).toBe(input));
    expect(f.nav).not.toHaveBeenCalled();
  });
  it("右の置換不可なら作成に進まず入力を失わない",async()=>{
    f.canReplace=false;mount("panel");const old=await screen.findByLabelText("本文 old");
    fireEvent.click(screen.getByRole("button",{name:"ノート一覧を開く"}));
    fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button",{name:/新規/}));
    expect(screen.getByText("保存・入力の確認が済んでから別のノートを選んでください。")).toBeTruthy();
    expect(screen.queryByLabelText("作成タイトル")).toBeNull();expect(screen.getByLabelText("本文 old")).toBe(old);
  });
  it.each(["center","panel","route"] as const)("%s: 拒否・結果不明は入力保持、開かない",async(side)=>{
    for(const m of ["refusal","unknown"]){
      f.mode=m;mount(side);await create(side);
      await screen.findByText(m==="refusal"?/作成できませんでした/:/作成できたか確認できません/);
      expect((screen.getByLabelText("作成タイトル") as HTMLInputElement).value).toBe("test");
      expect(screen.queryByLabelText("本文 new")).toBeNull();expect(f.nav).not.toHaveBeenCalled();cleanup();
    }
  });
  it.each(["center","panel"] as const)("%s: 確定応答だけで新しい編集者を作らない",async(side)=>{
    f.mode="omitted";mount(side);await create(side);await screen.findByText(/保存済みですが/);
    expect(screen.queryByLabelText("本文 new")).toBeNull();expect(f.nav).not.toHaveBeenCalled();
  });
  it.each(["center","panel"] as const)("%s 作成の確定をもう一方の一覧にも通知する",async(side)=>{
    const {container}=render(<><NotesWorkspace scope={scope}/><CompanionNotes {...{onOpenCreateArea: () => f.nav("legacy-create-area")}} scope={scope} choices={new Map()}/></>);
    await waitFor(()=>expect(screen.getAllByLabelText("本文 old")).toHaveLength(2));
    const center=within(container.querySelector(".central-notes") as HTMLElement);
    const panel=within(container.querySelector(".u21-notes") as HTMLElement);
    if(side==="center"){
      fireEvent.click(center.getByRole("button",{name:"新規ノートを作成"}));
    } else {
      fireEvent.click(panel.getByRole("button",{name:"ノート一覧を開く"}));
      fireEvent.click(within(panel.getByRole("dialog")).getByRole("button",{name:/新規/}));
    }
    fireEvent.change(screen.getByLabelText("作成タイトル"),{target:{value:"test"}});
    fireEvent.click(screen.getByRole("button",{name:"保存"}));
    await (side==="center"?center:panel).findByLabelText("本文 new");
    if(side==="center"){
      fireEvent.click(panel.getByRole("button",{name:"ノート一覧を開く"}));
      await within(panel.getByRole("dialog")).findByText("new",{selector:".u21-row-title > span"});
    } else await waitFor(()=>expect(container.querySelector('.central-notes a[data-doc="new"]')).not.toBeNull());
    expect(f.nav).not.toHaveBeenCalled();
  });
  it("右で送信中に既存エディタの置換可否が変われば古い所有者を保持",async()=>{
    f.defer=true; mount("panel"); const old=await screen.findByLabelText("本文 old"); fireEvent.change(old,{target:{value:"未保存の本文"}}); await create("panel");
    await waitFor(()=>expect(f.waiting).toBeTypeOf("function")); f.canReplace=false; f.waiting?.();
    await screen.findByText(/保存済みですが/); expect((screen.getByLabelText("本文 old") as HTMLInputElement).value).toBe("未保存の本文");
    expect(screen.queryByLabelText("本文 new")).toBeNull();
  });
  it("単独ルートは従来のS18へ一度だけ遷移",async()=>{
    mount("route");await create("route");await waitFor(()=>expect(f.nav).toHaveBeenCalledWith({to:"/documents/$documentId",params:{documentId:"new"}}));
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it("保留中のシェル遷移をホストのオープンより優先",async()=>{
    f.defer=true; mount("center"); await create("center"); await waitFor(()=>expect(f.waiting).toBeTypeOf("function"));
    const blocked=f.shellGo?.(); f.waiting?.(); expect(await blocked).toBe(false);
    expect(screen.queryByLabelText("本文 new")).toBeNull();expect(f.nav).not.toHaveBeenCalled();
  });
});
// 統合保留を示す回帰試験。通るまで本番へ適用しない。
it("フレームのview.right条件相当の折りたたみ・再展開で未保存の作成内容を失わない",async()=>{
 function Fixture(){const [right,R]=useState(true);const [choices]=useState(()=>new Map<string,string>());return <><button onClick={()=>R(v=>!v)}>ペイン切替</button>{right && <CompanionNotes scope={scope} choices={choices}/>}</>;}
 render(<Fixture/>); await screen.findByLabelText("本文 old");
 fireEvent.click(screen.getByRole("button",{name:"ノート一覧を開く"})); fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button",{name:/新規/}));
 fireEvent.change(await screen.findByLabelText("作成タイトル"),{target:{value:"未保存タイトル"}});
 fireEvent.click(screen.getByText("ペイン切替"));fireEvent.click(screen.getByText("ペイン切替"));
 expect((screen.queryByLabelText("作成タイトル") as HTMLInputElement|null)?.value).toBe("未保存タイトル");
});
