import test from 'node:test';
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,mkdir,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {enqueueArkEvidence,verifyArkSnapshot} from '../neon/ark.ts';
import {pairFixture} from './fixtures/pair.ts';
import {pumpOne} from '../src/worker.ts';
import {verifyHopHistories} from '../src/trace-replay.ts';

const fixtureDir=fileURLToPath(new URL('./fixtures/static-os/',import.meta.url));
const python=process.env.ARK_PYTHON||'python3';
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const sourceFiles=['ark_providers.py','ark_local.py'];

// Use the actual static-os Python snapshot implementation, not a reimplementation.
async function specimen(){
  const work=await mkdtemp(join(tmpdir(),'relativarkarp-'));
  const source=join(work,'source'),root=join(work,'ark');
  await mkdir(source);
  for(const file of sourceFiles)await copyFile(join(fixtureDir,file),join(source,file));
  const capture=[
    'import json,sys',
    'from pathlib import Path',
    'from ark_local import LocalFiles',
    'p=LocalFiles([Path(sys.argv[1])])',
    's=p.discover()[0]',
    'r=p.capture(s,Path(sys.argv[2]))',
    'assert r.status=="OK"',
    'print(json.dumps({"source_id":s.source_id,"snapshot_id":r.details["snapshot_id"]}))',
  ].join('\n');
  try{
    const result=JSON.parse(execFileSync(python,['-c',capture,source,root],{
      encoding:'utf8',env:{...process.env,PYTHONPATH:fixtureDir},
    }));
    const folder='folder_'+result.source_id.split('/')[1];
    const base=join(root,'Local',folder);
    const manifest=join(base,'snapshots',result.snapshot_id+'.json');
    return {work,source,root,base,manifest,...result};
  }catch(err){await rm(work,{recursive:true,force:true});throw err;}
}
async function withSpecimen(fn:(s:Awaited<ReturnType<typeof specimen>>)=>Promise<void>){
  const s=await specimen();
  try{await fn(s);}finally{await rm(s.work,{recursive:true,force:true});}
}

test('ARKSEED: real static-os snapshot verifies and restores independently',async()=>{
  await withSpecimen(async s=>{
    const evidence=await verifyArkSnapshot(s.manifest);
    assert.equal(evidence.snapshot_id,s.snapshot_id);
    assert.equal(evidence.source_id,s.source_id);
    assert.equal(evidence.file_count,2);
    assert.equal(evidence.verified_objects,2);
    const restore=join(s.work,'restored');
    const script=[
      'import json,sys',
      'from pathlib import Path',
      'from ark_local import LocalFiles',
      'p=LocalFiles([Path(sys.argv[1])])',
      's=p.discover()[0]',
      'print(json.dumps(p.restore(s,Path(sys.argv[2]),Path(sys.argv[3]))))',
    ].join('\n');
    const receipt=JSON.parse(execFileSync(python,['-c',script,s.source,s.root,restore],{
      encoding:'utf8',env:{...process.env,PYTHONPATH:fixtureDir},
    }));
    assert.equal(receipt.status,'OK');
    for(const name of sourceFiles){
      assert.equal(digest(await readFile(join(restore,name))),digest(await readFile(join(s.source,name))));
    }
    // CLI must work offline, without MX13_DATABASE_URL or a Neon identity.
    const command=fileURLToPath(new URL('../neon/cli.ts',import.meta.url));
    const output=execFileSync(process.execPath,['--experimental-strip-types',command,'ark-verify',s.manifest],{
      encoding:'utf8',env:{...process.env,MX13_DATABASE_URL:'',MX13_DB_HOST:''},
    });
    assert.deepEqual(JSON.parse(output),evidence);
  });
});

test('ARKSEED: signed Static OS evidence crosses Witness to Gate; cold replay sees REFUSE',async()=>{
  await withSpecimen(async s=>{
    const f=await pairFixture();
    const queued=await enqueueArkEvidence(f.stores[0],f.a,f.b,s.manifest);
    const record=await f.stores[0].claimOutbox(f.a,queued.crossing_id);
    assert.equal(record?.envelope.declared_kind,'MX13_ARK_EVIDENCE');
    assert.deepEqual(record?.envelope.parents,[]);
    assert.equal(record?.envelope.capability_ref,null);
    const payload=await f.stores[0].getPayload(f.a,record!.payloadAddress);
    const disclosed=JSON.parse(Buffer.from(payload!.bytes).toString('utf8'));
    assert.equal(disclosed.snapshot_id,queued.evidence.snapshot_id);
    for(const name of sourceFiles)assert.equal(JSON.stringify(disclosed).includes(name),false);
    assert.equal(JSON.stringify(disclosed).includes(s.source),false);

    const delivered=await pumpOne(f.a,{store:f.stores[0],fetch:f.network},queued.crossing_id);
    assert.equal(delivered.ok,true);
    const sourceTrace=await f.stores[0].readTrace(f.a,queued.crossing_id);
    const destinationTrace=await f.stores[1].readTrace(f.b,queued.crossing_id);
    assert.equal(destinationTrace.signed_hold?.kind,'MX13_HOLD');
    assert.equal(destinationTrace.signed_disposition?.kind,'MX13_REFUSE');
    const pins=Object.fromEntries([...f.stores[0].peers].map(([id,peer])=>[id,peer.fingerprint]));
    const report=await verifyHopHistories({
      crossing_id:queued.crossing_id,source_node:f.a,destination_node:f.b,
      particular:record!.payloadAddress,
    },sourceTrace,destinationTrace,[],pins);
    assert.equal(report.verified_crossings,1);
    assert.equal(report.verified_holds,1);
    assert.equal(report.verified_dispositions,1);
    assert.deepEqual(report.unresolved,[]);
    assert.equal(report.live_two_host_proven,false);
    assert.equal(report.source_bytes_rehashed,false);
    // REFUSE means no admission and cannot be promoted to replication.
    assert.equal(destinationTrace.signed_disposition?.semantic_effect,'ancestry-required');
  });
});

test('ARKSEED: corrupt object and forged snapshot are rejected before queueing',async()=>{
  await withSpecimen(async s=>{
    const document=JSON.parse(await readFile(s.manifest,'utf8'));
    const entry=document.files[0];
    const object=join(s.base,'objects','sha256',entry.sha256.slice(0,2),entry.sha256);
    const original=await readFile(object);
    try{
      await writeFile(object,Buffer.alloc(original.length,88));
      await assert.rejects(verifyArkSnapshot(s.manifest),/ARK_OBJECT_VERIFICATION_FAILED/);
      const f=await pairFixture();
      const before=f.stores[0].outbox.size;
      await assert.rejects(enqueueArkEvidence(f.stores[0],f.a,f.b,s.manifest),/ARK_OBJECT_VERIFICATION_FAILED/);
      assert.equal(f.stores[0].outbox.size,before);
    }finally{await writeFile(object,original);}
    document.files[0].size+=1;
    await writeFile(s.manifest,JSON.stringify(document));
    await assert.rejects(verifyArkSnapshot(s.manifest),/ARK_SNAPSHOT_DIGEST_MISMATCH/);
  });
});

test('ARKSEED: no transfer of signing authority and no forged ancestry',async()=>{
  await withSpecimen(async s=>{
    const f=await pairFixture();
    const queued=await enqueueArkEvidence(f.stores[0],f.a,f.b,s.manifest);
    const record=await f.stores[0].claimOutbox(f.a,queued.crossing_id);
    assert.equal(record?.envelope.requested_effect?.destination_disposition,'local');
    assert.equal(record?.envelope.capability_ref,null);
    assert.equal(record?.envelope.source_history_head,null);
    assert.deepEqual(record?.envelope.parents,[]);
    assert.equal(queued.evidence.disclosure,'no-file-paths-or-object-bytes');
    assert.equal(queued.evidence.statement,'snapshot-and-objects-verified-locally');
  });
});
