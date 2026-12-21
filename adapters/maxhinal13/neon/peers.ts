import {nodeDefinition,isNodeId} from '../src/nodes.ts';
import {publicKeyFingerprint} from '../src/relatte_v0.ts';
import type {NodeId} from '../src/model.ts';
import type {PublicNodeIdentity} from '../src/identity.ts';
import type {MeshStore,PeerRecord,SqlClientLike} from '../src/store.ts';

export type PeerPin = {nodeId:NodeId; ingressUrl:string; fingerprint:string};
export function checkPin(pin:PeerPin) {
  if(!pin||!isNodeId(pin.nodeId)||!/^sha256:[a-f0-9]{64}$/.test(pin.fingerprint))
    throw Error('INVALID_PEER_PIN');
  let u:URL;
  try { u=new URL(pin.ingressUrl); } catch { throw Error('INVALID_PINNED_ENDPOINT'); }
  if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||
    u.pathname!=='/mx13-ingress'||u.href!==pin.ingressUrl) throw Error('INVALID_PINNED_ENDPOINT');
}
export async function validatePinnedPeer(id:PublicNodeIdentity,pin:PeerPin):Promise<PeerRecord> {
  checkPin(pin);
  if(id?.node_id!==pin.nodeId||id.host_id!==nodeDefinition(pin.nodeId).host||id.key_version!==1)
    throw Error('IDENTITY_HOST_MISMATCH');
  const key=id.public_jwk;
  if(!key||typeof key!=='object'||'d' in key||key.kty!=='EC'||key.crv!=='P-256'||
     typeof key.x!=='string'||typeof key.y!=='string') throw Error('INVALID_IDENTITY_PUBLIC_KEY');
  const publicJwk={kty:key.kty,crv:key.crv,x:key.x,y:key.y};
  try { await crypto.subtle.importKey('jwk',publicJwk,{name:'ECDSA',namedCurve:'P-256'},false,['verify']); }
  catch { throw Error('INVALID_IDENTITY_PUBLIC_KEY'); }
  if(id.fingerprint!==pin.fingerprint||publicKeyFingerprint(publicJwk)!==pin.fingerprint)
    throw Error('PEER_FINGERPRINT_MISMATCH');
  return {nodeId:pin.nodeId,hostId:id.host_id,publicJwk,fingerprint:pin.fingerprint,ingressUrl:pin.ingressUrl,active:true};
}

export async function enrollPinnedPeer(sql:SqlClientLike,id:PublicNodeIdentity,pin:PeerPin) {
  if(!sql.begin) throw Error('TRANSACTION_REQUIRED');
  const p=await validatePinnedPeer(id,pin);
  return sql.begin(async tx=>{
    await tx.unsafe(`insert into mx13_host.peers(node_id,host_id,public_jwk,fingerprint,ingress_url)
      values($1,$2,$3::jsonb,$4,$5) on conflict(node_id) do nothing`,
      [p.nodeId,p.hostId,JSON.stringify(p.publicJwk),p.fingerprint,p.ingressUrl]);
    const [row]=await tx.unsafe(`select host_id,public_jwk,fingerprint,ingress_url,active
      from mx13_host.peers where node_id=$1 for update`,[p.nodeId]);
    if(!row||row.host_id!==p.hostId||row.fingerprint!==p.fingerprint||
      publicKeyFingerprint(row.public_jwk)!==p.fingerprint) throw Error('PEER_KEY_ROTATION_REQUIRES_CEREMONY');
    if(row.ingress_url!==p.ingressUrl) throw Error('PEER_ENDPOINT_CHANGE_REQUIRES_CEREMONY');
    if(!row.active) throw Error('PEER_INACTIVE');
    return p;
  });
}

export function pinnedStore<T extends MeshStore>(store:T,pins:readonly PeerPin[]):T {
  const active=new Map<NodeId,PeerPin>();
  for(const pin of pins) {
    checkPin(pin);
    if(active.has(pin.nodeId)) throw Error('DUPLICATE_PEER_PIN');
    active.set(pin.nodeId,{...pin});
  }
  const load=async(node:NodeId)=>{
    const pin=active.get(node);
    if(!pin) return null;
    const p=await store.loadPeer(node);
    if(!p?.active||p.nodeId!==node||p.hostId!==nodeDefinition(node).host||
      p.ingressUrl!==pin.ingressUrl||p.fingerprint!==pin.fingerprint||
      publicKeyFingerprint(p.publicJwk)!==pin.fingerprint) return null;
    return p;
  };
  return new Proxy(store,{get(target,key){
    if(key==='loadPeer')return load;
    const v=Reflect.get(target,key,target);
    return typeof v==='function'?v.bind(target):v;
  }});
}
