import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateP256KeyPair, publicKeyFingerprint} from '../src/relatte_v0.ts';
import {validatePinnedPeer, enrollPinnedPeer, pinnedStore} from '../neon/peers.ts';
import {pairFixture} from './fixtures/pair.ts';
import {pumpOne} from '../src/worker.ts';

const gate='mx13:02-gate', url='https://gate.example.test/mx13-ingress';
const publicIdentity=async()=>{
  const keys=await generateP256KeyPair();
  return {node_id:gate, host_id:'pantry-gate', key_version:1,
    public_jwk:keys.publicKeyJwk, fingerprint:publicKeyFingerprint(keys.publicKeyJwk)};
};
test('enroll one explicitly pinned peer, with no bundle or provider hostname',async()=>{
  const id=await publicIdentity();
  const pin={nodeId:gate, ingressUrl:url, fingerprint:id.fingerprint};
  const peer=await validatePinnedPeer(id,pin);
  assert.equal(peer.ingressUrl,url);
  for(const [value,pattern] of [
    ['http://gate.example.test/mx13-ingress', /INVALID_PINNED_ENDPOINT/],
    ['https://gate.example.test/mx13-ingress?next=x', /INVALID_PINNED_ENDPOINT/],
    ['https://u@gate.example.test/mx13-ingress', /INVALID_PINNED_ENDPOINT/],
  ] as const) await assert.rejects(validatePinnedPeer(id,{...pin,ingressUrl:value}),pattern);

  const rows=new Map<string,any>();
  const sql:any={unsafe:async(q:string,args:any[])=>{
    const [node,host,jwk,fingerprint,endpoint]=args;
    if(q.startsWith('insert')&&!rows.has(node))
      rows.set(node,{host_id:host,public_jwk:JSON.parse(jwk),fingerprint,ingress_url:endpoint,active:true});
    return q.startsWith('select')?[rows.get(node)]:[];
  }};
  sql.begin=(fn:any)=>fn(sql);
  await enrollPinnedPeer(sql,id,pin);
  await enrollPinnedPeer(sql,id,pin);
  const swap=await publicIdentity();
  await assert.rejects(enrollPinnedPeer(sql,swap,{...pin,fingerprint:swap.fingerprint}), /PEER_KEY_ROTATION_REQUIRES_CEREMONY/);
  await assert.rejects(enrollPinnedPeer(sql,id,{...pin,ingressUrl:'https://other.example.test/mx13-ingress'}), /PEER_ENDPOINT_CHANGE_REQUIRES_CEREMONY/);
  rows.get(gate).active=false;
  await assert.rejects(enrollPinnedPeer(sql,id,pin), /PEER_INACTIVE/);
  assert.equal(rows.size,1);
});
test('fingerprint is independently pinned and imported, not trusted from discovery', async()=>{
  const id=await publicIdentity(), pin={nodeId:gate,ingressUrl:url,fingerprint:id.fingerprint};
  await assert.rejects(validatePinnedPeer(await publicIdentity(),pin), /PEER_FINGERPRINT_MISMATCH/);
  await assert.rejects(validatePinnedPeer({...id,host_id:'WITNESS'},pin), /IDENTITY_HOST_MISMATCH/);
  await assert.rejects(validatePinnedPeer({...id,public_jwk:{...id.public_jwk,d:'private'}},pin), /INVALID_IDENTITY_PUBLIC_KEY/);
});
test('worker reaches one exact pinned endpoint; default Supabase worker still refuses it', async()=>{
  const f=await pairFixture();
  const dest=f.stores[0].peers.get(gate)!;
  dest.ingressUrl=url;
  let calls=0;
  const fetch=(async(u:any,o:any)=>{assert.equal(u,url);calls++;return f.network(u,o)}) as typeof globalThis.fetch;
  assert.equal((await pumpOne(f.a,{store:f.stores[0],fetch})).error,'UNTRUSTED_PEER_ENDPOINT');
  const pin={nodeId:gate,ingressUrl:url,fingerprint:dest.fingerprint};
  const store=pinnedStore(f.stores[0],[pin]);
  dest.ingressUrl='https://not-pinned.example.test/mx13-ingress';
  assert.equal((await pumpOne(f.a,{store,fetch,pinnedEndpoint:(n)=>n===gate?url:undefined})).ok,false);
  assert.equal(calls,0);
  dest.ingressUrl=url;
  assert.equal((await pumpOne(f.a,{store,fetch,pinnedEndpoint:(n)=>n===gate?url:undefined})).ok,true);
  assert.equal(calls,1);
});
