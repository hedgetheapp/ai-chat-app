import assert from "node:assert/strict";
import test from "node:test";
import {current, hits, insert, safeMeta, trigger, validNoteId} from "./note-reference.ts";
const id="01234567-89ab-7123-8def-000000000001", id2="01234567-89ab-7123-8def-000000000002";
const row={id,project_id:"p",is_pinned_context:0,doc_status:"draft",title:"A"};
const t=(s)=>trigger(s,s.length,s.length);
test("slash at start, whitespace, hard break, mid-draft, emoji offsets",()=>{
  for(const s of ["/a"," /a","x\n/a","😀 /a"]) assert.equal(t(s)?.query,"a");
  assert.deepEqual(trigger("/x tail",2,2),{start:0,end:2,query:"x"});
});
test("not dates, URL path, unseparated slash, double slash, selected or trailing newline",()=>{
  for (const s of ["https://a/","2026/12","a/b","//x","/x\n","/x/"]) assert.equal(t(s),null);
  assert.equal(trigger(" /x",2,3),null);
});
test("strict UUIDv7, no suffix or hidden navigation",()=>{
  assert.equal(validNoteId(id),true);
  for(const v of [id+"\n",id+"?x",id+"#a",id.replace("-7","-4"),"../"+id,id.replace("-8def","-7def")]) assert.equal(validNoteId(v),false);
});
test("unknown/wrong conversation, revoked binding deny",()=>{
  const g={conversationId:"c",projectId:"p",revision:"1",isCurrent:()=>true};
  assert(!current(undefined,"c"));assert(!current(g,"d"));assert(current(g,"c"));
  assert(!current({...g,projectId:" "},"c"));assert(!current({...g,isCurrent:()=>false},"c"));
});
test("strict project, archive, duplicate, rank pinned, strip data beyond metadata",()=>{
  const second={...row,id:id2,title:"Ａ2",is_pinned_context:1};
  const meta=safeMeta([row,second],"p");
  assert.deepEqual(hits(meta,"a").map(n=>n.id),[id2,id]);assert(!("content_md" in meta[0]));
  assert.deepEqual(safeMeta([row,{...second,project_id:"other"}],"p"),[]);
  assert.deepEqual(safeMeta([row,{...row}],"p"),[]);assert.deepEqual(safeMeta([{...row,doc_status:"archived"}],"p"),[]);
});
test("literal label escapes Markdown, keeps tail, places caret, supports second insertion",()=>{
  const r={id,title:"x](https://bad) &amp; # * <x> [ \\ z",pinned:false};
  const a=insert("😀 /a tail",5,5,r); assert(a);
  assert(a.text.includes("x\\]\\(https\\:\\/\\/bad\\)"));
  assert.equal(a.text.slice(a.caret)," tail");assert(a.text.startsWith("😀 [📄 "));
  const b=insert(a.text+" /",a.text.length+2,a.text.length+2,r);assert(b);
  assert.equal(b.text.split("](note:").length,3);
});
