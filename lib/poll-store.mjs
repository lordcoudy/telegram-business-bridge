// The SQLite adapter commits each batch in one transaction.
const LEASE_MS=60000;
const validUser=u=>typeof u==='string'&&u.length>0&&u.length<=256;
const int=n=>Number.isSafeInteger(n)&&n>=0;
export const validProcessedSeqs=seqs=>Array.isArray(seqs)&&seqs.length>=1&&seqs.length<=20&&seqs.every(n=>Number.isSafeInteger(n)&&n>0)&&new Set(seqs).size===seqs.length;
// Persist only a fixed method label and a bounded integer, never upstream text.
export function normalizePollDiagnostic(value){return {method:['getWebhookInfo','getUpdates'].includes(value?.method)?value.method:null,httpStatus:Number.isInteger(value?.httpStatus)&&value.httpStatus>=100&&value.httpStatus<=599?value.httpStatus:null};}
export function makePollStore(DB){
  const db=()=>{if(!DB)throw Error('storage_unavailable');return DB;};
  const guard=user=>{if(!validUser(user))throw Error('invalid_owner');};
  return {
    async acquire(user,now){
      guard(user);if(!int(now))throw Error('invalid_time');
      const results=await db().batch([
        db().prepare('INSERT OR IGNORE INTO telegram_poll_state (user_id) VALUES (?)').bind(user),
        db().prepare('UPDATE telegram_poll_state SET fence=fence+1, lease_until=?, last_attempt=? WHERE user_id=? AND enabled=1 AND paused_reason IS NULL AND lease_until<=? AND (last_attempt IS NULL OR last_attempt<=?) RETURNING fence,lease_until,cursor').bind(now+LEASE_MS,now,user,now,now-60000),
      ]);
      const row=results[1].results[0];return row?{fence:row.fence,leaseUntil:row.lease_until,cursor:row.cursor}:null;
    },
    async retryAllowed(user,fence,now){
      guard(user);if(!int(fence)||!int(now))throw Error('invalid_retry');
      const row=await db().prepare('SELECT fence FROM telegram_poll_state WHERE user_id=? AND fence=? AND enabled=1 AND paused_reason IS NULL AND lease_until>?').bind(user,fence,now+5000).first();
      return !!row;
    },
    async commit(user,fence,now,records,nextCursor,batchSize){
      guard(user);if(!int(fence)||!int(now)||!Array.isArray(records)||!int(batchSize)||batchSize>10||batchSize<records.length||!(nextCursor===null||int(nextCursor)))throw Error('invalid_commit');
      for(const r of records)if(!int(r.updateId)||r.version!==1||typeof r.iv!=='string'||typeof r.ciphertext!=='string'||r.ciphertext.length>2000000)throw Error('invalid_record');
      if((batchSize===0)!==(nextCursor===null)||records.some(record=>record.updateId>=nextCursor))throw Error('invalid_cursor');
      const statements=records.map(r=>db().prepare('INSERT INTO telegram_inbox (user_id,update_id,version,iv,ciphertext) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM telegram_poll_state WHERE user_id=? AND fence=? AND lease_until>? AND enabled=1 AND paused_reason IS NULL AND (cursor IS NULL OR ? IS NULL OR ?>=cursor)) ON CONFLICT(user_id,update_id) DO NOTHING').bind(user,r.updateId,r.version,r.iv,r.ciphertext,user,fence,now,nextCursor,nextCursor));
      statements.push(db().prepare('UPDATE telegram_poll_state SET cursor=COALESCE(?,cursor), last_batch_count=? WHERE user_id=? AND fence=? AND lease_until>? AND enabled=1 AND paused_reason IS NULL AND (cursor IS NULL OR ? IS NULL OR ?>=cursor) RETURNING cursor').bind(nextCursor,batchSize,user,fence,now,nextCursor,nextCursor));
      const results=await db().batch(statements);
      return results.at(-1).results.length===1;
    },
    async release(user,fence,lastSuccess=null,pauseReason=null,diagnostic=null){
      guard(user);if(!int(fence)||!(lastSuccess===null||int(lastSuccess))||!(pauseReason===null||typeof pauseReason==='string'&&/^[a-z_]{1,64}$/.test(pauseReason)))throw Error('invalid_release');
      const safe=normalizePollDiagnostic(diagnostic);
      const r=await db().prepare('UPDATE telegram_poll_state SET last_error_method=CASE WHEN ? THEN ? ELSE last_error_method END,last_error_http_status=CASE WHEN ? THEN ? ELSE last_error_http_status END,lease_until=0,last_success=COALESCE(?,last_success),paused_reason=COALESCE(?,paused_reason) WHERE user_id=? AND fence=?').bind(diagnostic!==null?1:0,safe.method,diagnostic!==null?1:0,safe.httpStatus,lastSuccess,pauseReason,user,fence).run();return r.meta.changes===1;
    },
    async status(user){guard(user);const row=await db().prepare('SELECT last_error_method AS lastErrorMethod,last_error_http_status AS lastErrorHttpStatus,enabled,paused_reason AS pausedReason,last_success AS lastSuccess,last_attempt AS lastAttempt,last_batch_count AS lastBatchCount,lease_until AS leaseUntil,cursor,read_seq AS readThrough FROM telegram_poll_state WHERE user_id=?').bind(user).first();const counts=await db().prepare('SELECT COUNT(*) AS storedCount,COALESCE(MAX(seq),0) AS latestSeq,SUM(CASE WHEN seq>COALESCE((SELECT read_seq FROM telegram_poll_state WHERE user_id=?),0) AND processed=0 THEN 1 ELSE 0 END) AS unreadCount FROM telegram_inbox WHERE user_id=?').bind(user,user).first();return {lastErrorMethod:null,lastErrorHttpStatus:null,...(row??{enabled:0,pausedReason:null,lastSuccess:null,lastAttempt:null,lastBatchCount:null,leaseUntil:0,cursor:null,readThrough:0}),...counts,enabled:row?.enabled===1,unreadCount:counts.unreadCount??0};},
    // Paging needs only the owner cursor, never aggregate counts over retained history.
    async readCursor(user){guard(user);const row=await db().prepare('SELECT read_seq AS readThrough FROM telegram_poll_state WHERE user_id=?').bind(user).first();return row?.readThrough??0;},
    async list(user,afterSeq=0,limit=20,unreadOnly=false){guard(user);if(!int(afterSeq)||!Number.isInteger(limit)||limit<1||limit>20)throw Error('invalid_page');if(typeof unreadOnly!=='boolean')throw Error('invalid_page');const r=await db().prepare('SELECT seq,update_id AS updateId,version,iv,ciphertext FROM telegram_inbox WHERE user_id=? AND seq>?'+(unreadOnly?' AND processed=0':'')+' ORDER BY seq ASC LIMIT ?').bind(user,afterSeq,limit).all();return r.results;},
    // Local processing is not delivery. Atomic owner-bound explicit selection only.
    async markProcessed(user,seqs){
      guard(user);if(!validProcessedSeqs(seqs))throw Error('invalid_sequences');
      const slots=seqs.map(()=>'?').join(',');
      const r=await db().prepare(`UPDATE telegram_inbox SET processed=1 WHERE user_id=? AND seq IN (${slots}) AND (SELECT COUNT(*) FROM telegram_inbox WHERE user_id=? AND seq IN (${slots}))=? RETURNING seq`).bind(user,...seqs,user,...seqs,seqs.length).all();
      return r.results.map(row=>row.seq).sort((a,b)=>a-b);
    },
    async setPaused(user,paused,reason='owner_paused'){guard(user);if(typeof paused!=='boolean'||!/^[a-z_]{1,64}$/.test(reason))throw Error('invalid_pause');const r=await db().batch([db().prepare('INSERT OR IGNORE INTO telegram_poll_state (user_id) VALUES (?)').bind(user),db().prepare('UPDATE telegram_poll_state SET enabled=?,paused_reason=?,fence=fence+1 WHERE user_id=?').bind(paused?0:1,paused?reason:null,user)]);return r[1].meta.changes===1;},
  };
}
