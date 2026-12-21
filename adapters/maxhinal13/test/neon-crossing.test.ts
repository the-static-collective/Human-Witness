import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {request} from 'node:https';
import {PGlite} from '@electric-sql/pglite';
import {createPrivateIngress} from '../neon/server.ts';
import {pilotSchema} from '../neon/schema.ts';
import {ensurePilotIdentity, scopedStore, enqueueProbe} from '../neon/node.ts';
import {enrollPinnedPeer,pinnedStore} from '../neon/peers.ts';
import {pumpOne} from '../src/worker.ts';
import {sha256Address} from '../src/payload.ts';
import type {SqlClientLike} from '../src/store.ts';

function sqlFor(db:PGlite):SqlClientLike {
  return {
    unsafe:async(q,p)=>p ? (await db.query(q,p)).rows : (await db.exec(q)).at(-1)!.rows,
    begin:fn=>db.transaction(tx=>fn({unsafe:async(q,p)=>(await tx.query(q,p)).rows})),
  };
}

test('two durable databases: authenticated HTTPS, refusal, retry, reopen, offline replay',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mx13-it-'));
  const path=(s:string)=>join(dir,s);
  const a='mx13:01-witness',b='mx13:02-gate';
  let dbA: PGlite|undefined, dbB: PGlite|undefined;
  let server: ReturnType<typeof createPrivateIngress>|undefined;
  try {
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','1',
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',path('key'),'-out',path('cert')],{stdio:'ignore'});
    const cert=await readFile(path('cert')),key=await readFile(path('key'));
    dbA=new PGlite(path('a'));dbB=new PGlite(path('b'));
    const sqlA=sqlFor(dbA),sqlB=sqlFor(dbB);
    await Promise.all([dbA.exec(pilotSchema(a)),dbB.exec(pilotSchema(b))]);
    await assert.rejects(scopedStore(sqlA,b), /PILOT_SCOPE_MISMATCH/);
    await assert.rejects(dbA.exec(pilotSchema(b)),/PILOT_SCOPE_MISMATCH/);
    const [idA,idB]=await Promise.all([ensurePilotIdentity(sqlA,a),ensurePilotIdentity(sqlB,b)]);
    assert.notEqual(idA.fingerprint,idB.fingerprint);
    assert.equal((await ensurePilotIdentity(sqlA,a)).fingerprint,idA.fingerprint);
    const source=await scopedStore(sqlA,a),dest=await scopedStore(sqlB,b);
    const pinA={nodeId:a,ingressUrl:'https://127.0.0.1:9443/mx13-ingress',fingerprint:idA.fingerprint};
    server=createPrivateIngress({key,cert},b,pinnedStore(dest,[pinA]));
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const addr=server.address();
    assert.ok(addr&&typeof addr==='object');
    const pinB={nodeId:b,ingressUrl:`https://127.0.0.1:${addr.port}/mx13-ingress`,fingerprint:idB.fingerprint};
    await enrollPinnedPeer(sqlA,idB,pinB);
    const crossing=await enqueueProbe(source,a,b);
    const pinned=pinnedStore(source,[pinB]);
    let sent:any;
    const send=async(url:string,body:unknown)=>new Promise<Response>((resolve,reject)=>{
      const req=request(url,{ca:cert,method:'POST',headers:{'content-type':'application/json'}},res=>{
        const chunks:Buffer[]=[];res.on('data',b=>chunks.push(b));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode})));res.on('error',reject);
      });
      req.on('error',reject);req.end(JSON.stringify(body));
    });
    const fetcher=(async (url:any,opts:any)=>{
      assert.equal(opts.redirect,'error');sent=JSON.parse(opts.body);return send(url,sent);
    }) as typeof fetch;
    const deps={store:pinned,fetch:fetcher,pinnedEndpoint:(n:string)=>n===b?pinB.ingressUrl:undefined};
    // The registry on the receiving node has no trust in the sender yet.
    assert.equal((await pumpOne(a,deps,crossing)).error,'REMOTE_HTTP_400');
    assert.equal(await dest.getInbound(b,crossing),null);
    await enrollPinnedPeer(sqlB,idA,pinA);
    // SQL itself refuses replacing the enrolled address.
    await assert.rejects(sqlB.unsafe('update mx13_host.peers set ingress_url=$1 where node_id=$2',
      ['https://other.example.test/mx13-ingress',a]),/PEER_CHANGE_REQUIRES_CEREMONY/);
    const tampered=structuredClone(sent);tampered.envelope.declared_kind='TAMPERED';
    assert.equal((await send(pinB.ingressUrl,tampered)).status,400);
    assert.equal(await dest.getInbound(b,crossing),null);
    assert.equal((await pumpOne(a,deps,crossing)).ok,true);
    const retried=await (await send(pinB.ingressUrl,sent)).json();
    assert.equal(retried.replayed,true);
    assert.equal(retried.disposition_receipt.kind,'MX13_REFUSE');
    assert.equal((await source.claimOutbox(a,crossing))?.state,'COMPLETE');
    assert.equal((await sqlB.unsafe('select count(*)::int n from mx13_n02.inbox'))[0].n,1);
    assert.equal((await sqlB.unsafe('select count(*)::int n from mx13_n02.receipts'))[0].n,2);
    const particular=sent.envelope.source_particular;
    const delivered=await dest.getPayload(b,particular);
    assert.equal(await sha256Address(delivered!.bytes),particular);
    await new Promise<void>(r=>server!.close(()=>r()));server=undefined;
    await Promise.all([dbA.close(),dbB.close()]);
    dbA=new PGlite(path('a'));dbB=new PGlite(path('b'));
    const artifacts=await Promise.all([
      (await scopedStore(sqlFor(dbA),a)).readTrace(a,crossing),
      (await scopedStore(sqlFor(dbB),b)).readTrace(b,crossing),
    ]);
    await Promise.all([dbA.close(),dbB.close()]);dbA=dbB=undefined;
    await writeFile(path('evidence.json'),JSON.stringify({expected:{crossing_id:crossing,source_node:a,destination_node:b,particular},
      source:artifacts[0],destination:artifacts[1],pins:[pinA,pinB]}));
    const response=JSON.parse(execFileSync(process.execPath,['--experimental-strip-types',
      new URL('../neon/cli.ts',import.meta.url).pathname,'replay',path('evidence.json')],{encoding:'utf8'}));
    assert.equal(response.verified_crossings,1);
    assert.equal(response.verified_holds,1);
    assert.equal(response.verified_dispositions,1);
    assert.deepEqual(response.unresolved,[]);
    assert.equal(response.live_two_host_proven,false);
  } finally {
    server?.close(); await Promise.all([dbA?.close(),dbB?.close()]);
    await rm(dir,{recursive:true,force:true});
  }
});
