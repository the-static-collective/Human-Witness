import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {isNodeId} from '../src/nodes.ts';
import {pumpOne} from '../src/worker.ts';
import {verifyHopHistories} from '../src/trace-replay.ts';
import {pilotSchema} from './schema.ts';
import {checkPin,enrollPinnedPeer,pinnedStore} from './peers.ts';
import type {PeerPin} from './peers.ts';
import {ensurePilotIdentity,enqueueProbe,scopedStore} from './node.ts';
import {createPrivateIngress} from './server.ts';
import {enqueueArkEvidence,verifyArkSnapshot} from './ark.ts';

function env(k:string) { const v=process.env[k]; if(!v)throw Error('MISSING_'+k); return v; }
function json(file:string) { return JSON.parse(readFileSync(file,'utf8')); }
function out(value:unknown){console.log(JSON.stringify(value));}
async function main(){
  const [command,node,argument]=process.argv.slice(2);
  if(command==='replay'){
    const {expected,source,destination,pins}=json(node);
    if(!Array.isArray(pins)||pins.length!==2||new Set(pins.map((p:PeerPin)=>p.nodeId)).size!==2)
      throw Error('TWO_TRUSTED_PINS_REQUIRED');
    for(const pin of pins)checkPin(pin);
    const report=await verifyHopHistories(expected,source,destination,[],
      Object.fromEntries(pins.map((pin:PeerPin)=>[pin.nodeId,pin.fingerprint])));
    out(report);return;
  }
  if(command==='ark-verify'){
    if(!node)throw Error('ARK_MANIFEST_REQUIRED');
    out(await verifyArkSnapshot(node));return;
  }
  if(!isNodeId(node))throw Error('UNKNOWN_LOCAL_NODE');
  if(command==='schema'){process.stdout.write(pilotSchema(node));return;}
  const {openNeon}=await import('./db.ts');
  const db=openNeon(env('MX13_DATABASE_URL'),env('MX13_DB_HOST'));
  const {sql}=db;
  try {
    if(command==='init'){
      await sql.begin!(tx=>tx.unsafe(pilotSchema(node)));
      out(await ensurePilotIdentity(sql,node)); return;
    }
    const local=await scopedStore(sql,node);
    if(command==='trace'){
      const proof=await local.readTrace(node,argument);
      out(proof);return;
    }
    const pin:PeerPin=json(env('MX13_PEER_PIN_FILE'));
    checkPin(pin);
    if(pin.nodeId===node)throw Error('SELF_PEER_FORBIDDEN');
    if(command==='enroll'){
      const peer=await enrollPinnedPeer(sql,json(argument),pin);
      out({enrolled:peer.nodeId,fingerprint:peer.fingerprint});return;
    }
    const store=pinnedStore(local,[pin]);
    if(command==='serve'){
      const u=new URL(env('MX13_LOCAL_ENDPOINT'));
      if(u.protocol!=='https:'||u.hostname!=='127.0.0.1'||u.pathname!=='/mx13-ingress'||!u.port||
         u.username||u.password||u.search||u.hash)throw Error('LOOPBACK_PILOT_ONLY');
      await local.loadNodeKey(node);
      const server=createPrivateIngress({cert:readFileSync(env('MX13_TLS_CERT')),key:readFileSync(env('MX13_TLS_KEY'))},node,store);
      server.listen(Number(u.port),u.hostname);
      await once(server,'listening');
      out({listening:true,node});
      const stop=()=>server.close();
      process.once('SIGTERM',stop);
      process.once('SIGINT',stop);
      await once(server,'close');
      return;
    }
    if(command==='ark-queue'){
      if(node!=='mx13:01-witness'||pin.nodeId!=='mx13:02-gate')throw Error('ARK_PILOT_DIRECTION_ONLY');
      if(!argument)throw Error('ARK_MANIFEST_REQUIRED');
      if(!await store.loadPeer(pin.nodeId))throw Error('PEER_NOT_ENROLLED');
      out(await enqueueArkEvidence(store,node,pin.nodeId,argument));return;
    }
    if(command==='queue'){
      if(node!=='mx13:01-witness'||pin.nodeId!=='mx13:02-gate') throw Error('PILOT_DIRECTION_ONLY');
      if(!await store.loadPeer(pin.nodeId))throw Error('PEER_NOT_ENROLLED');
      out({crossing_id:await enqueueProbe(store,node,pin.nodeId)});return;
    }
    if(command==='pump'){
      if(!/^relatte-crossing-v0:[0-9a-f]{64}$/.test(argument))throw Error('EXPLICIT_CROSSING_REQUIRED');
      const result=await pumpOne(node,{store,fetch,pinnedEndpoint:n=>n===pin.nodeId?pin.ingressUrl:undefined},argument);
      out(result);
      if(!result.ok)process.exitCode=1;
      return;
    }
    throw Error('UNKNOWN_COMMAND');
  } finally {await db.close();}
}
main().catch(e=>{
  const code=e instanceof Error&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'PILOT_FAILED';
  console.error(code);process.exitCode=1;
});
