const test = require('node:test');
const assert = require('node:assert/strict');
const SQLite = require('better-sqlite3');

test('D5 per-person recovery counters use a profile index', () => {
  const db = new SQLite(':memory:');
  try {
    db.exec('CREATE TABLE speaker_profiles(id INTEGER PRIMARY KEY)');
    require('../../src/helpers/voiceRecordingIdentity').open(db);
    const ip = db.prepare('INSERT INTO speaker_profiles VALUES(?)');
    const ins = db.prepare("INSERT INTO voice_evidence_provenance(sample_id,profile_id,state,recording_id) VALUES(?,?,'resolved','r')");
    db.transaction(() => { for(let p=1;p<=500;p++) { ip.run(p); for(let i=0;i<20;i++) ins.run(p+'-'+i,p); } })();
    const sql = state => `SELECT count(*) AS n FROM voice_evidence_provenance WHERE profile_id=? AND (state='${state}' OR recovery_state='${state}')`;
    const queries = ['recovery_failed','unrecoverable'].map(state => db.prepare(sql(state)));
    function bench() { const start=performance.now(); for(let p=1;p<=500;p++) for(const q of queries) q.get(p); return performance.now()-start; }
    bench(); const times = Array.from({length:3},bench).sort((a,b)=>a-b);
    const plans = ['recovery_failed','unrecoverable'].map(state => db.prepare('EXPLAIN QUERY PLAN '+sql(state)).all(1));
    console.log(JSON.stringify({medianMs:times[1], plans}));
    for (const plan of plans) assert.ok(plan.every(row => !row.detail.includes('SCAN voice_evidence_provenance')), 'per-person counts must not scan the full provenance table');
  } finally { db.close(); }
});
