/** RELATIVARKARP: verify a Living Ark local snapshot before crossing evidence.
 *
 * No archive objects, file paths, private keys, or credentials are transferred.
 * A destination's HOLD/REFUSE/ADMIT remains governed by its own constitution.
 */
import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, readFile, realpath, stat} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {keyMaterial} from '../src/worker.ts';
import {sealCrossingEnvelope} from '../src/relatte_v0.ts';
import {sha256Address,MAX_PAYLOAD_BYTES} from '../src/payload.ts';
import type {NodeId} from '../src/model.ts';
import type {MeshStore} from '../src/store.ts';

const HEX=/^[0-9a-f]{64}$/;
const FOLDER=/^folder_[0-9a-f]{32}$/;
const SOURCE=/^local:folder\/[0-9a-f]{32}$/;
const MANIFEST_LIMIT=24*1024*1024;

function sha(bytes:Uint8Array):string{
  return createHash('sha256').update(bytes).digest('hex');
}

/** Python json.dumps(..., sort_keys=True, separators=(',',':')) byte encoding. */
function pythonCanonical(value:unknown):string{
  if(value===null||typeof value==='boolean'||typeof value==='number'){
    if(typeof value==='number'&&(!Number.isSafeInteger(value)||value<0))throw Error('INVALID_SNAPSHOT_NUMBER');
    return JSON.stringify(value);
  }
  if(typeof value==='string'){
    return JSON.stringify(value).replace(/[\u007f-\uffff]/g,char=>
      [...char].map(c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')).join(''));
  }
  if(Array.isArray(value))return '['+value.map(pythonCanonical).join(',')+']';
  if(value&&typeof value==='object'){
    const obj=value as Record<string,unknown>;
    return '{'+Object.keys(obj).sort().map(k=>pythonCanonical(k)+':'+pythonCanonical(obj[k])).join(',')+'}';
  }
  throw Error('INVALID_SNAPSHOT_VALUE');
}

async function hashObject(path:string):Promise<{hash:string;bytes:number}>{
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink())throw Error('ARK_OBJECT_NOT_REGULAR_FILE');
  const h=createHash('sha256');
  let bytes=0;
  for await(const chunk of createReadStream(path)){
    bytes+=(chunk as Buffer).length;
    h.update(chunk as Buffer);
  }
  return {hash:h.digest('hex'),bytes};
}

export interface ArkEvidence {
  schema:'relativarkarp.ark-evidence/v0';
  source_schema:'living-ark.local.v1';
  source_id:string;
  snapshot_id:string;
  manifest_sha256:string;
  file_count:number;
  total_bytes:number;
  verified_objects:number;
  statement:'snapshot-and-objects-verified-locally';
  disclosure:'no-file-paths-or-object-bytes';
}

/** Fail closed: no object is admitted on the basis of a manifest alone. */
export async function verifyArkSnapshot(manifestFile:string):Promise<ArkEvidence>{
  const file=resolve(manifestFile);
  const info=await lstat(file);
  if(!info.isFile()||info.isSymbolicLink()||info.size>MANIFEST_LIMIT)
    throw Error('ARK_MANIFEST_NOT_REGULAR_OR_TOO_LARGE');
  const base=dirname(dirname(file));
  if(basename(dirname(file))!=='snapshots'||!FOLDER.test(basename(base)))
    throw Error('ARK_MANIFEST_LOCATION_INVALID');
  if((await realpath(base))!==base||(await realpath(file))!==file)
    throw Error('ARK_SYMLINK_LOCATION_REJECTED');
  const raw=await readFile(file);
  if(raw.length>MANIFEST_LIMIT)throw Error('ARK_MANIFEST_TOO_LARGE');
  let document:any;
  try{document=JSON.parse(raw.toString('utf8'));}catch{throw Error('ARK_INVALID_MANIFEST_JSON');}
  if(document?.schema!=='living-ark.local.v1'||!SOURCE.test(document.source_id)||
     !HEX.test(document.snapshot_id)||basename(file)!==document.snapshot_id+'.json'||
     basename(base)!==document.source_id.replace('local:folder/','folder_')||
     !Array.isArray(document.files))throw Error('ARK_INVALID_MANIFEST');
  const expected=sha(Buffer.from(pythonCanonical(document.files),'utf8'));
  if(expected!==document.snapshot_id)throw Error('ARK_SNAPSHOT_DIGEST_MISMATCH');
  const seen=new Set<string>();
  let total=0;
  for(const entry of document.files){
    if(!entry||typeof entry.path!=='string'||entry.path.startsWith('/')||
       entry.path.includes('\\')||entry.path.split('/').some((p:string)=>!p||p==='.'||p==='..')||
       !HEX.test(entry.sha256)||!Number.isSafeInteger(entry.size)||entry.size<0)
      throw Error('ARK_INVALID_FILE_ENTRY');
    if(seen.has(entry.path))throw Error('ARK_DUPLICATE_FILE_PATH');
    seen.add(entry.path);
    const objectPath=join(base,'objects','sha256',entry.sha256.slice(0,2),entry.sha256);
    // Reject symlinks at every path component, including parent directories.
    let walk=base;
    for(const component of ['objects','sha256',entry.sha256.slice(0,2),entry.sha256]){
      walk=join(walk,component);
      if((await lstat(walk)).isSymbolicLink())throw Error('ARK_OBJECT_SYMLINK_REJECTED');
    }
    if(!(resolve(objectPath)).startsWith(base+sep))throw Error('ARK_OBJECT_ESCAPES_ROOT');
    const actual=await hashObject(objectPath);
    if(actual.hash!==entry.sha256||actual.bytes!==entry.size)
      throw Error('ARK_OBJECT_VERIFICATION_FAILED');
    total+=actual.bytes;
    if(!Number.isSafeInteger(total))throw Error('ARK_TOTAL_BYTES_OVERFLOW');
  }
  return {schema:'relativarkarp.ark-evidence/v0',source_schema:document.schema,
    source_id:document.source_id,snapshot_id:document.snapshot_id,
    manifest_sha256:sha(raw),file_count:document.files.length,total_bytes:total,
    verified_objects:document.files.length,
    statement:'snapshot-and-objects-verified-locally',
    disclosure:'no-file-paths-or-object-bytes'};
}

/** Only the explicit N01 to N02 pilot is implemented; send requires separate pump. */
export async function enqueueArkEvidence(
  store:MeshStore,source:NodeId,destination:NodeId,manifestFile:string
):Promise<{crossing_id:string;evidence:ArkEvidence}>{
  if(source!=='mx13:01-witness'||destination!=='mx13:02-gate')
    throw Error('ARK_PILOT_DIRECTION_ONLY');
  const evidence=await verifyArkSnapshot(manifestFile);
  const bytes=Buffer.from(JSON.stringify(evidence),'utf8');
  if(bytes.length>MAX_PAYLOAD_BYTES)throw Error('ARK_EVIDENCE_TOO_LARGE');
  const address=await sha256Address(bytes);
  const keys=await keyMaterial(await store.loadNodeKey(source),source);
  const envelope=await sealCrossingEnvelope({
    schema:'relatte.crossing-envelope/v0',protocol_version:'0',
    source_particular:address,source_world:source,source_history_head:null,parents:[],
    declared_kind:'MX13_ARK_EVIDENCE',
    payload_refs:[{address,byte_length:bytes.length,role:'particular',
      media_type:'application/vnd.relativarkarp.evidence+json',observed_name:'ark-evidence.json'}],
    requested_effect:{destination_disposition:'local'},capability_ref:null,
    privacy_policy:{file_names:'omitted',archive_bytes:'not-transferred'},
    audience_policy:{destination},return_address:source,created_at:new Date().toISOString(),
    extensions:{relativarkarp:{contract:'relativarkarp.ark-evidence/v0',
      snapshot_id:evidence.snapshot_id,claim_limit:'observation-only; no custody replication or authority transfer'}},
  },keys);
  await store.putPayload(source,{address,bytes:new Uint8Array(bytes),
    byteLength:bytes.length,observedName:'ark-evidence.json',
    detectedMediaType:'application/vnd.relativarkarp.evidence+json'});
  await store.enqueueOutbox(source,{crossingId:envelope.crossing_id,
    destinationNodeId:destination,envelope,payloadAddress:address});
  return {crossing_id:envelope.crossing_id,evidence};
}
