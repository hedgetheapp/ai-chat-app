"""Standalone synthetic SQLite test; does not open APP_DB or any network connection."""
import json, re, sqlite3, sys
from pathlib import Path
def run(sql):
    db=sqlite3.connect(':memory:')
    db.row_factory=sqlite3.Row
    db.executescript("""
    CREATE TABLE conversations(id TEXT PRIMARY KEY, title, project_id, parent_conversation_id, root_message_id, created_at, is_archived, scope_type);
    CREATE TABLE projects(id TEXT PRIMARY KEY, name);
    CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id,project_id,sender_type,delivery_status,server_seq,created_at,content_md,sender_member_id,job_id,turn_seq,structured_actions_json);
    CREATE TABLE ai_jobs(id TEXT PRIMARY KEY,conversation_id,status,message_id,result_message_id,started_at,baton_source_type,baton_source_job_id);
    INSERT INTO projects VALUES ('p','Project'),('q','Other');
    INSERT INTO conversations VALUES ('main','',NULL,NULL,NULL,'2026-01-01',0,'main'),('project','','p',NULL,NULL,'2026-01-01',0,'project_stream');
    INSERT INTO conversations VALUES ('t1','Main thread',NULL,'main','r1','2026-01-01',1,'thread'),('t2','Project thread','p','project','r2','2026-01-01',0,'thread'),
    ('bad','Wrong project','p','main','r1','2026-01-01',0,'thread');
    INSERT INTO messages VALUES ('r1','main',NULL,'user','accepted',1,'2026-01-01','Root',NULL,NULL,NULL,NULL),('r2','project','p','user','accepted',1,'2026-01-01','Root',NULL,NULL,NULL,NULL);
    INSERT INTO messages VALUES ('u','t2','p','user','accepted',1,'2026-01-01','Request',NULL,NULL,1,NULL),('r','t2','p','ai_member','completed',2,'2026-01-01','Public reply','a','j',1,NULL);
    INSERT INTO messages VALUES ('hidden','t2','p','system','completed',3,'2026-01-01','DO NOT LEAK',NULL,NULL,1,NULL);
    INSERT INTO ai_jobs VALUES ('j','t2','completed','u','r',NULL,NULL,NULL);
    """)
    def snapshot():
        return {r['id']:dict(r) for r in db.execute(sql)}
    d=snapshot()
    assert set(d)=={'t1','t2'} and d['t1']['project_id'] is None and d['t2']['project_name']=='Project'
    assert d['t1']['is_archived']==1 and d['t1']['state']=='unknown'
    assert d['t2']['state']=='complete' and d['t2']['replies']==2 and d['t2']['excerpt']=='Public reply'
    assert json.loads(d['t2']['actor_json'])==['user','member:a'] and 'DO NOT LEAK' not in repr(d)
    # Exact same origin binding as fetchThreadOrigin: parent + root + null-safe project.
    for root, incorrect, correct, thread in [
        ('r1','p',None,'t1'),('r2','q','p','t2'),('r2',None,'p','t2')
    ]:
        db.execute("UPDATE messages SET project_id=? WHERE id=?", (incorrect,root))
        assert thread not in snapshot()
        db.execute("UPDATE messages SET project_id=? WHERE id=?", (correct,root))
        assert thread in snapshot()
    db.execute("UPDATE ai_jobs SET result_message_id='different'")
    assert snapshot()['t2']['state']!='complete'
    db.execute("UPDATE ai_jobs SET status='waiting_approval'")
    assert snapshot()['t2']['state']=='approval'
    db.execute("UPDATE ai_jobs SET status='running', started_at='2026-01-01T00:00:00Z'")
    assert snapshot()['t2']['state']=='running'
    db.execute("UPDATE ai_jobs SET status='completed',result_message_id='r'")
    db.execute("INSERT INTO messages VALUES ('new','t2','p','user','accepted',4,'2026-01-02','Another request',NULL,NULL,2,NULL)")
    assert snapshot()['t2']['state']=='unknown'
    db.execute("UPDATE ai_jobs SET status='failed'")
    assert snapshot()['t2']['state']=='attention'
    # Old unknown status and a newly, independently proven latest request.
    db.execute("UPDATE ai_jobs SET status='future_state' WHERE id='j'")
    db.execute("INSERT INTO messages VALUES ('new-r','t2','p','ai_member','completed',5,'2026-01-02','New result','a','new-j',2,NULL)")
    db.execute("INSERT INTO ai_jobs VALUES ('new-j','t2','completed','new','new-r',NULL,NULL,NULL)")
    assert snapshot()['t2']['state']=='unknown'
    db.execute("UPDATE ai_jobs SET status='completed' WHERE id='j'")
    assert snapshot()['t2']['state']=='complete'
    for status in ['failed','manual_review','unresumable']:
        db.execute("UPDATE ai_jobs SET status=? WHERE id='j'", (status,))
        assert snapshot()['t2']['state']=='attention'
    db.execute("UPDATE ai_jobs SET status='completed' WHERE id='j'")
    db.execute("INSERT INTO ai_jobs VALUES ('unmatched','t2','completed','missing','new-r',NULL,NULL,NULL)")
    assert snapshot()['t2']['state']=='unknown'
    db.execute("DELETE FROM ai_jobs WHERE id='unmatched'")
    db.execute("UPDATE conversations SET is_archived=1 WHERE id='t2'")
    assert snapshot()['t2']['state']=='complete' and snapshot()['t2']['is_archived']==1
    db.execute("INSERT INTO ai_jobs VALUES ('extra','t2','completed','new','r',NULL,NULL,NULL)")
    assert snapshot()['t2']['state']=='unknown'
    # SQL output boundary (server's readThreadIndex turns 1001 into HTTP 422).
    for n in range(998):
        db.execute("INSERT INTO conversations VALUES (?, '', NULL,'main','r1','2026-01-01',0,'thread')", ('b'+str(n),))
    assert len(snapshot())==1000
    db.execute("INSERT INTO conversations VALUES ('overflow','',NULL,'main','r1','2026-01-01',0,'thread')")
    assert len(snapshot())==1001
    print('PASS: scope, wrong parent, archive, verified complete, public preview/count/actors, missing result, approval, running, reopened, failed')
if __name__=='__main__':
    path=Path(__file__).resolve().parents[1]/'src/conversations/thread-index.ts'
    run(re.search(r'export const threadIndexSql = `(.+?)`;',path.read_text(),re.S)[1])
