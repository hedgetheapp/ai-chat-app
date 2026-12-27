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

test("AI-reference and favorite are independent; either gives the same upper rank",()=>{
  const id3=id.slice(0,-1)+"3", id4=id.slice(0,-1)+"4", id5=id.slice(0,-1)+"5";
  const ordinary={...row,title:"A hit",is_favorite:0};
  const favorite={...row,id:id2,title:"B hit",is_favorite:1};
  const both={...row,id:id3,title:"C hit",is_pinned_context:1,is_favorite:1};
  const ai={...row,id:id4,title:"D hit",is_pinned_context:1,is_favorite:0};
  const tie={...favorite,id:id5};
  const source=[both,ordinary,tie,ai,favorite];
  const meta=safeMeta(source,"p");
  const byId=new Map(meta.map(r=>[r.id,r]));
  assert.deepEqual([ordinary,favorite,both,ai].map(r=>[byId.get(r.id).pinned,byId.get(r.id).favorite]),
    [[false,false],[false,true],[true,true],[true,false]]);
  // "Both" does not get a greater rank than a single flag; title then ID is unchanged.
  assert.deepEqual(hits(meta,"ＨＩＴ").map(r=>r.id),[id2,id5,id3,id4,id]);
  assert.deepEqual(meta.map(r=>r.id),source.map(r=>r.id)); // don't mutate listing
  assert.deepEqual(hits(meta,"d hit").map(r=>r.id),[id4]);
  assert.deepEqual(hits(meta,"not found"),[]);
});
test("missing favorite keeps exactly the former AI-reference/title/ID order",()=>{
  const id3=id.slice(0,-1)+"3", id4=id.slice(0,-1)+"4";
  const src=[
    {...row,id:id3,title:"A hit",is_pinned_context:0},
    {...row,id:id4,title:"Z hit",is_pinned_context:1},
    {...row,id:id2,title:"B hit",is_pinned_context:1},
    {...row,title:"B hit",is_pinned_context:1},
  ];
  const meta=safeMeta(src,"p");
  assert(meta.every(r=>r.favorite===false));
  const legacy=meta.map(({favorite,...r})=>r);
  const oldOrder=[...legacy].sort((a,b)=>Number(b.pinned)-Number(a.pinned)||a.title.localeCompare(b.title,"ja")||a.id.localeCompare(b.id));
  assert.deepEqual(hits(meta,"hit").map(r=>r.id),oldOrder.map(r=>r.id));
  assert.deepEqual(hits(legacy,"hit"),oldOrder); // callers with old NoteMeta still work
});
test("unknown favorite values never raise priority or waive existing project/ID/archive filters",()=>{
  for (const is_favorite of [undefined,null,false,true,2,"1"]) {
    const projected=safeMeta([{...row,is_favorite}],"p");
    assert.equal(projected[0].favorite,false);
    assert.equal(projected[0].pinned,false);
  }
  const favorite={...row,is_favorite:1};
  assert.deepEqual(safeMeta([favorite,{...favorite,id:id2,project_id:"other"}],"p"),[]);
  assert.deepEqual(safeMeta([favorite,{...favorite}],"p"),[]);
  assert.deepEqual(safeMeta([{...favorite,doc_status:"archived"}],"p"),[]);
  assert.deepEqual(safeMeta([{...favorite,id:"invalid"}],"p"),[]);
});
