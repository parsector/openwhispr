const test = require("node:test");
const assert = require("node:assert/strict");
const Module=require("node:module"),orig=Module._load;
Module._load=function(id,...args){if(id==="electron")return {app:{isReady:()=>false,getPath:()=>"/unavailable"}};if(id.endsWith("/debugLogger")||id==="./debugLogger")return new Proxy({}, {get:()=>()=>{}});return orig.call(this,id,...args);};
const {performance}=require("node:perf_hooks"), crypto=require("node:crypto"), SQLite=require("better-sqlite3");
const Manager=require("../../src/helpers/database"), audio=require("../../src/helpers/voiceExemplarAudio");
const key=Buffer.alloc(32,7);
let decrypts=0,decryptedBytes=0;
const encryption={getWorkerKey:()=>Buffer.from(key),encryptBytes(bytes){const iv=Buffer.alloc(12,5),c=crypto.createCipheriv("aes-256-gcm",key,iv);return Buffer.concat([iv,c.update(bytes),c.final(),c.getAuthTag()]);},decryptBytes(bytes){decrypts++;decryptedBytes+=bytes.length-28;const d=crypto.createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));d.setAuthTag(bytes.subarray(-16));return Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]);}};
function setup(n,s){
let queries=0;const db=new SQLite(":memory:",{verbose:()=>queries++});
db.exec("CREATE TABLE speaker_profiles(id INTEGER PRIMARY KEY,display_name TEXT,email TEXT,embedding BLOB,embedding_version INTEGER,sample_count INTEGER,voice_usable INTEGER,voice_needs_reapproval INTEGER DEFAULT 0,created_at TEXT,updated_at TEXT); CREATE TABLE voice_exemplars(id TEXT PRIMARY KEY,profile_id INTEGER,approved_at TEXT,embedding BLOB); CREATE INDEX idx_voice_exemplars_profile_approved ON voice_exemplars(profile_id,approved_at,id); CREATE TABLE voice_evidence_provenance(sample_id TEXT PRIMARY KEY,profile_id INTEGER,state TEXT,recording_id TEXT,reason TEXT);");
audio.open(db);audio.registerStore(db,{encryption});
const vector=Buffer.from(Float32Array.from({length:192},(_,i)=>i===0?1:0).buffer);
const wav=Buffer.alloc(44+8*24000*2,1),cipher=encryption.encryptBytes(wav),hash=crypto.createHash("sha256").update(wav).digest("hex");
const ip=db.prepare("INSERT INTO speaker_profiles VALUES(?,?,NULL,?,3,?,1,0,NULL,NULL)");
const ia=db.prepare("INSERT INTO voice_exemplar_audio(id,profile_id,note_id,note_title,row_ids,revision,track,start_sample,end_sample,duration_ms,byte_length,codec,sample_rate,content_hash,ciphertext,embedding,recording_id) VALUES(?,?,1,'fixture','[]','r','mic',0,192000,8000,?,'wav',24000,?,?,?,?)");
const ir=db.prepare("INSERT INTO voice_evidence_provenance VALUES(?,?,'resolved',?,NULL)");
db.transaction(()=>{for(let p=1;p<=n;p++){ip.run(p,"P"+p,vector,s);for(let i=0;i<s;i++){const id=p+"-"+i,rec="recording-"+(i%2);ia.run(id,p,wav.length,hash,cipher,vector,rec);ir.run(id,p,rec);}}})();
const manager=Object.assign(Object.create(Manager.prototype),{db});
return {db,manager,reset(){queries=decrypts=decryptedBytes=0;},counts(){return {queries,decrypts,decryptedBytes};}};
}
test('D1 unchanged verified profile lookups do not decrypt the library again', () => {
  const f = setup(10, 20);
  try {
    f.manager.getSpeakerProfiles(true);
    const times = [];
    for(let i=0;i<5;i++) {
      f.reset(); const start=performance.now();
      assert.equal(f.manager.getSpeakerProfiles(true).length, 10);
      times.push(performance.now()-start);
    }
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({medianMs:times[2], ...f.counts()}));
    assert.equal(f.counts().decrypts, 0);
    f.db.prepare("UPDATE voice_exemplar_audio SET ciphertext = zeroblob(length(ciphertext)) WHERE profile_id=1").run();
    assert.equal(f.manager.getSpeakerProfiles(true).length, 9, 'changed ciphertext revokes the cached profile');
    key.fill(9);
    assert.equal(f.manager.getSpeakerProfiles(true).length, 0, 'changed key revokes every cached profile');
  } finally { f.db.close(); key.fill(7); }
});
