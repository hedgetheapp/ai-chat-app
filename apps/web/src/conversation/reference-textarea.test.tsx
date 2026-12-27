// Candidate for the existing application's Vitest + React Testing Library environment.
import {useRef,useState} from "react";
import {act,cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {ReferenceTextArea} from "./reference-textarea";
import {readNoteIndex} from "../documents/note-index";
import {Markdown} from "../components/markdown";
import {listing} from "../documents/documents-api";
import type {NoteScope} from "../documents/note-reference";

vi.mock("../documents/documents-api",()=>({listing:vi.fn()}));
const id="01234567-89ab-7123-8def-000000000001";
const g:NoteScope={projectId:"p",conversationId:"c",revision:"1",subscribe:()=>()=>{},isCurrent:()=>true};
const submit=vi.fn();
function Fixture({scope,initial=""}:{scope?:NoteScope;initial?:string}) {
  const r=useRef<HTMLTextAreaElement>(null);
  const [value,set]=useState(initial);
  return <form onSubmit={e=>{e.preventDefault();submit();}}>
    <ReferenceTextArea aria-label="本文" editor={r} conversation="c" scope={scope} value={value}
      onChange={e=>set(e.target.value)} replaceDraft={(before,after)=>{if(value!==before)return false;set(after);return true;}}/>
    <output data-testid="saved">{value}</output>
    <button type="submit">送信</button>
  </form>;
}
function enterSlash(){
  const el=screen.getByRole("textbox") as HTMLTextAreaElement;
  el.focus(); fireEvent.change(el,{target:{value:"/n",selectionStart:2,selectionEnd:2}});return el;
}
const row={id,project_id:"p",doc_status:"draft",title:"Note1",is_pinned_context:1};
// Test fixture generates listing's validated contract; body contents are never used.
const sample=[row] as Awaited<ReturnType<typeof listing>>;
beforeEach(()=>{vi.resetAllMocks();});
afterEach(()=>{cleanup();});
it("explicit Enter selects after second scope lookup without submitting",async()=>{
  vi.mocked(listing).mockResolvedValue(sample);render(<Fixture scope={g}/>);
  const el=enterSlash();await screen.findByRole("option",{name:"Note1"});
  fireEvent.keyDown(el,{key:"Enter"});
  await waitFor(()=>expect(screen.getByTestId("saved").textContent).toBe("[📄 Note1](note:"+id+")"));
  expect(el.value).toBe("📄 Note1");
  expect(listing).toHaveBeenCalledTimes(2);expect(submit).not.toHaveBeenCalled();
});
it("late or missing grant does not fetch, rejected recheck does not insert",async()=>{
  const view=render(<Fixture/>);enterSlash();expect(listing).not.toHaveBeenCalled();
  vi.mocked(listing).mockResolvedValueOnce(sample).mockRejectedValueOnce(new Error("fixture"));
  view.rerender(<Fixture scope={g}/>);
  const el=screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(el,{target:{value:"/no",selectionStart:3,selectionEnd:3}});
  await screen.findByRole("option");fireEvent.keyDown(el,{key:"Tab"});
  await waitFor(()=>expect(screen.queryByRole("option")).toBeNull());
  expect(el.value).toBe("/no");expect(submit).not.toHaveBeenCalled();
});
it("revocation removes loaded title; clicking does not open a window or navigate",async()=>{
  let live=true; let update=()=>{};
  const scope={...g,subscribe:(fn:()=>void)=>{update=fn;return ()=>{};},isCurrent:()=>live};
  vi.mocked(listing).mockResolvedValue(sample.map(r=>({...r,title:"Verified"})));
  const index=await readNoteIndex(scope,"c",new AbortController().signal);
  if (!index) throw new Error("test fixture: index missing");
  const noteView={scope,conversationId:"c",index};
  const view=render(<Markdown content={"[supplied](note:"+id+")"} noteView={noteView}/>);
  expect(view.getByText("Verified").closest("a,button")).toBeNull();
  act(()=>{live=false;update();});
  expect(view.queryByText("Verified")).toBeNull();expect(view.getByText("ノート参照")).toBeTruthy();
});

const ref1="[📄 Note1](note:"+id+")";
const ref2="[📄 Two](note:01234567-89ab-7123-8def-000000000002)";
const saved=()=>screen.getByTestId("saved").textContent;
function box(){return screen.getByRole("textbox") as HTMLTextAreaElement;}
it("shows a single label and backspaces the entire reference just picked",async()=>{
  vi.mocked(listing).mockResolvedValue(sample);const v=render(<Fixture scope={g}/>);
  const el=enterSlash();await screen.findByRole("option");fireEvent.keyDown(el,{key:"Enter"});
  await waitFor(()=>expect(saved()).toBe(ref1));
  expect(v.container.querySelector("[data-note-chip]")?.textContent).toBe("📄 Note1");
  expect(el.selectionStart).toBe(el.value.length);
  fireEvent.keyDown(el,{key:"Backspace"});expect(saved()).toBe("");expect(el.value).toBe("");
});
it("typing inside a label inserts after it, without modifying its stored ID",()=>{
  render(<Fixture initial={"x"+ref1+"y"+ref2} scope={g}/>);
  const el=box();el.focus();el.setSelectionRange(4,4);
  el.dispatchEvent(new InputEvent("beforeinput",{inputType:"insertText",data:"!",bubbles:true}));
  fireEvent.change(el,{target:{value:el.value.slice(0,4)+"!"+el.value.slice(4),selectionStart:5,selectionEnd:5}});
  expect(saved()).toBe("x"+ref1+"!y"+ref2);
});
it("Delete and partial selections remove whole tokens, leaving neighbors intact",()=>{
  const first=render(<Fixture initial={"x"+ref1+"y"+ref2+"z"} scope={g}/>);
  let el=box();el.setSelectionRange(1,1);fireEvent.keyDown(el,{key:"Delete"});
  expect(saved()).toBe("xy"+ref2+"z");
  first.unmount();render(<Fixture initial={"x"+ref1+"y"+ref2+"z"} scope={g}/>);
  el=box();el.setSelectionRange(3,6);fireEvent.keyDown(el,{key:"Backspace"});expect(saved()).toBe("xy"+ref2+"z");
});
it("IME owns keys/preedit and commits final text without damaging adjacent references",()=>{
  render(<Fixture initial={"x"+ref1+"y"+ref2} scope={g}/>);
  const el=box();el.focus();const before=el.value,pos="x📄 Note1".length;
  el.setSelectionRange(pos,pos);fireEvent.compositionStart(el);
  expect(fireEvent.keyDown(el,{key:"Backspace",keyCode:229,isComposing:true})).toBe(true);
  expect(saved()).toBe("x"+ref1+"y"+ref2);
  fireEvent.change(el,{target:{value:before.slice(0,pos)+"変換"+before.slice(pos)}});
  expect(saved()).toBe("x"+ref1+"y"+ref2);
  fireEvent.compositionEnd(el,{data:"変換"});expect(saved()).toBe("x"+ref1+"変換y"+ref2);
});
