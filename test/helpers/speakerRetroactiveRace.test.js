const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
test("A2 retroactive snapshot preserves a newer final acceptance", async () => {
const path=require("node:path");
const Module=require("node:module");
const speakerScope=require("../../src/helpers/noteSpeakerScope");
const rosterPolicy=require("../../src/helpers/speakerRosterPolicy");
const doc=require("../../src/helpers/transcriptDocument");
const {isSpeakerLocked}=require("../../src/helpers/speakerAssignmentPolicy");
const profiles=[
 {id:1,display_name:"Alice",email:"alice@example.com",voice_usable:1,sample_count:1,embedding:Buffer.from(Float32Array.of(1,0).buffer)},
 {id:2,display_name:"Bob",email:"bob@example.com",voice_usable:1,sample_count:1,embedding:Buffer.from(Float32Array.of(0,1).buffer)}
];
let note={id:42,participants:"[]"};
const scope=rosterPolicy.resolveSpeakerRoster(note,null,profiles);
const row=(name,p)=>({id:"r1",text:"hello",source:"system",speaker:"speaker_0",speakerName:name,speakerDecision:speakerScope.decision(scope,{path:"final",profile:p,profiles})});
const old=row("Alice",profiles[0]), newer=row("Bob",profiles[1]);
const sibling={id:"r2",text:"other",source:"system",speaker:"speaker_1"};
note.transcript=doc.writeTranscriptDocument([old,sibling],0);
let resume,entered;
const blocked=new Promise(r=>resume=r), started=new Promise(r=>entered=r);
let done;
const finished=new Promise(r=>done=r);
const database={
 getNote:()=>structuredClone(note),getSpeakerProfiles:()=>profiles,
 getNoteSpeakerEmbeddings:()=>[{speaker_id:"speaker_1",embedding:profiles[0].embedding}],
 updateNote(id,updates,options){
  const current=note.transcript;
  if (Object.hasOwn(options, "expectedTranscript") && options.expectedTranscript !== current) { done(); return {success:false,error:"transcript_changed"}; }
  let raw=updates.transcript;
  if(options.reconcileTranscript)raw=doc.reconcileAutomaticTranscript(raw,current,note);
  raw=speakerScope.enforceTranscript(database,id,raw,{storedRows:doc.readTranscriptDocument(current).rows});
  note={...note,transcript:raw};done();return {success:true,note};
 }
};
const realRequire=Module.createRequire(path.resolve("src/helpers/ipcHandlers.js"));
const localRequire=name=>{
 if(name==="./speakerEmbeddings")return {cosineSimilarity:(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0)};
 if(name==="./speakerRowEvaluation")return {prepareSpeakerRowEvaluations:async()=>{entered();await blocked;return new Map()}};
 return realRequire(name);
};
const source=fs.readFileSync("src/helpers/ipcHandlers.js","utf8");
const method=source.slice(source.indexOf("  _retroactiveMapping("),source.indexOf("  // Stored profiles in the current embedding version"));
const Job=Function("require","speakerScope","rosterPolicy","isSpeakerLocked","debugLogger",
 "return class {"+method+"}")(localRequire,speakerScope,rosterPolicy,isSpeakerLocked,{warn:console.error});
return (async()=>{
 const job=new Job();job.databaseManager=database;
 job._retroactiveMapping(profiles[0],42);
 await started;
 note.transcript=doc.writeTranscriptDocument([newer,sibling],0);
 console.log("newer final committed:",doc.readTranscriptDocument(note.transcript).rows[0].speakerName);
 resume();await finished;
 const rows=doc.readTranscriptDocument(note.transcript).rows;
 assert.equal(rows[0].speakerName,"Bob");

 console.log("older retroactive snapshot committed:",rows[0].speakerName,"sibling suggestion:",rows[1].suggestedName);
})();
});
