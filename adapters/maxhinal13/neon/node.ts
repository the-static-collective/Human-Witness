import {Buffer} from 'node:buffer';
import {randomUUID} from 'node:crypto';
import {generateP256KeyPair,publicKeyFingerprint,sealCrossingEnvelope} from '../src/relatte_v0.ts';
import {nodeDefinition} from '../src/nodes.ts';
import {PostgresMeshStore} from '../src/store.ts';
import type {SqlClientLike} from '../src/store.ts';
import type {NodeId} from '../src/model.ts';
import type {PublicNodeIdentity} from '../src/identity.ts';
import {sha256Address} from '../src/payload.ts';
import {keyMaterial} from '../src/worker.ts';

export async function scopedStore(sql:SqlClientLike,node:NodeId) {
  const [scope]=await sql.unsafe('select node_id from mx13_host.pilot_scope where unique_scope');
  if(scope?.node_id!==node||!sql.begin) throw Error('PILOT_SCOPE_MISMATCH');
  return new PostgresMeshStore(sql,nodeDefinition(node).host,[node]);
}

export async function ensurePilotIdentity(sql:SqlClientLike,node:NodeId):Promise<PublicNodeIdentity> {
  await scopedStore(sql,node);
  if(!sql.begin) throw Error('TRANSACTION_REQUIRED');
  return sql.begin(async tx=>{
    const pair=await generateP256KeyPair(), pub=pair.publicKeyJwk;
    const fp=publicKeyFingerprint(pub);
    await tx.unsafe(`insert into mx13_host.node_keys(node_id,key_version,public_jwk,private_jwk,fingerprint)
      values($1,1,$2::jsonb,$3::jsonb,$4) on conflict(node_id) do nothing`,
      [node,JSON.stringify(pub),JSON.stringify(await crypto.subtle.exportKey('jwk',pair.privateKey)),fp]);
    const [row]=await tx.unsafe('select node_id,key_version,public_jwk,fingerprint,active from mx13_host.node_keys where node_id=$1',[node]);
    if(!row?.active||row.key_version!==1||publicKeyFingerprint(row.public_jwk)!==row.fingerprint)
      throw Error('IDENTITY_BOOTSTRAP_INCOMPLETE');
    return {node_id:node,host_id:nodeDefinition(node).host,key_version:row.key_version, public_jwk:row.public_jwk,fingerprint:row.fingerprint};
  });
}

export async function enqueueProbe(store:PostgresMeshStore,source:NodeId,dest:NodeId) {
  const keys=await keyMaterial(await store.loadNodeKey(source),source);
  const bytes=Buffer.from('MAXHINAL-13 synthetic unproven filing suggestion '+randomUUID(),'utf8');
  const address=await sha256Address(bytes), filename='synthetic-no-ancestry.txt', media='text/plain';
  const envelope=await sealCrossingEnvelope({
    schema:'relatte.crossing-envelope/v0',protocol_version:'0',
    source_particular:address,source_world:source,source_history_head:null,parents:[],
    declared_kind:'MX13_TWO_WORLD_PROBE',
    payload_refs:[{address,byte_length:bytes.length,role:'particular',media_type:media,observed_name:filename}],
    requested_effect:{destination_disposition:'local'},capability_ref:null,privacy_policy:null,
    audience_policy:{destination:dest},return_address:source,created_at:new Date().toISOString(),extensions:{},
  },keys);
  await store.putPayload(source,{address,bytes,byteLength:bytes.length,observedName:filename,detectedMediaType:media});
  await store.enqueueOutbox(source,{crossingId:envelope.crossing_id,destinationNodeId:dest,envelope,payloadAddress:address});
  return envelope.crossing_id;
}
