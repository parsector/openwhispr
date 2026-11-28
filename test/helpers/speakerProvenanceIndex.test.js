const test = require('node:test');
const assert = require('node:assert/strict');
const SQLite = require('better-sqlite3');

test('D5 per-person recovery counters use a profile index', () => {
  const db = new SQLite(':memory:');
  try {
    db.exec('CREATE TABLE speaker_profiles(id INTEGER PRIMARY KEY, voice_needs_reapproval INTEGER DEFAULT 0); CREATE TABLE voice_exemplars(id TEXT PRIMARY KEY, profile_id INTEGER, approved_at TEXT)');
    require('../../src/helpers/voiceExemplarAudio').open(db);
    require('../../src/helpers/voiceRecordingIdentity').open(db);
    const ip = db.prepare('INSERT INTO speaker_profiles(id) VALUES(?)');
    const ins = db.prepare("INSERT INTO voice_evidence_provenance(sample_id,profile_id,state,recording_id) VALUES(?,?,'resolved','r')");
    db.transaction(() => { for(let p=1;p<=500;p++) { ip.run(p); for(let i=0;i<20;i++) ins.run(p+'-'+i,p); } })();
    // Observe SQL prepared by the real progress/provenanceCounts path rather
    // than substituting copies of its predicates.
    const statements = new Set();
    const prepare = db.prepare.bind(db);
    db.prepare = sql => { if (/SELECT count.*voice_evidence_provenance/.test(sql)) statements.add(sql); return prepare(sql); };
    const { progress } = require('../../src/helpers/voiceEnrollment');
    prepare("UPDATE voice_evidence_provenance SET state='recovery_failed',recording_id=NULL WHERE sample_id='1-0'").run();
    prepare("UPDATE voice_evidence_provenance SET recovery_state='unrecoverable' WHERE sample_id='1-1'").run();
    assert.equal(progress({db}, 1).recoveryFailed, 1);
    assert.equal(progress({db}, 1).unrecoverable, 1);
    assert.equal(progress({db}, 2).recoveryFailed, 0);
    function bench() { const start=performance.now(); for(let p=1;p<=500;p++) progress({db},p); return performance.now()-start; }
    bench(); const times = Array.from({length:3},bench).sort((a,b)=>a-b);
    assert.equal(statements.size, 2);
    const plans = [...statements].map(sql => prepare('EXPLAIN QUERY PLAN '+sql).all(1));
    console.log(JSON.stringify({medianMs:times[1], plans}));
    for (const plan of plans) assert.ok(plan.every(row => !row.detail.includes('SCAN voice_evidence_provenance')), 'per-person counts must not scan the full provenance table');
  } finally { db.close(); }
});
