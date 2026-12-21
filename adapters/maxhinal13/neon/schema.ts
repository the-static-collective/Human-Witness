import {readFileSync} from 'node:fs';
import {nodeDefinition,nodeSchema} from '../src/nodes.ts';
import type {NodeId} from '../src/model.ts';

/** Reuse exact inbox/outbox/receipt DDL for the one local node. No Supabase roles. */
export function pilotSchema(node:NodeId):string {
  const host=nodeDefinition(node).host==='WITNESS'?'witness':'pantry-gate';
  const src=readFileSync(new URL(`../sql/${host}/001_maxhinal13.sql`,import.meta.url),'utf8');
  const name=nodeSchema(node);
  const start=src.indexOf(`create schema if not exists ${name};`);
  if(start<0) throw Error('NODE_SCHEMA_NOT_FOUND');
  const stop=src.indexOf('create schema if not exists mx13_n',start+1);
  const section=src.slice(start,stop<0?src.length:stop);
  const pinCheck="ingress_url like 'https://%.supabase.co/functions/v1/mx13-ingress'";
  if(!src.includes(pinCheck)||!section.includes(`create table if not exists ${name}.ancestry`))
    throw Error('SOURCE_SCHEMA_DRIFT');
  const hostSchema=src.slice(0,src.indexOf('create schema if not exists mx13_n'))
    .replace(pinCheck,()=>"ingress_url ~ '^https://[^/?#@]+/mx13-ingress$'");
  return "select pg_advisory_xact_lock(hashtext('mx13-pilot-schema'));\n"+(hostSchema+section).replaceAll('from public, anon, authenticated','from public')+`
    create table if not exists mx13_host.pilot_scope(
      unique_scope boolean primary key default true check (unique_scope),
      node_id text not null check (node_id = '${node}')
    );
    revoke all on mx13_host.pilot_scope from public;
    insert into mx13_host.pilot_scope(node_id) select '${node}' where not exists (select 1 from mx13_host.pilot_scope) on conflict do nothing;
    do $verify$
    begin
      if (select node_id from mx13_host.pilot_scope where unique_scope) is distinct from '${node}'
        or (select count(*) from pg_namespace where nspname ~ '^mx13_n(0[1-9]|1[0-3])$') <> 1 then
        raise exception 'PILOT_SCOPE_MISMATCH';
      end if;
    end
    $verify$;
    create or replace function mx13_host.protect_peer_pin() returns trigger
      language plpgsql set search_path=pg_catalog as $pin$
    begin
      if tg_op='DELETE' then raise exception 'PEER_REMOVAL_REQUIRES_CEREMONY'; end if;
      if (new.node_id,new.host_id,new.ingress_url,new.fingerprint,new.public_jwk)
        is distinct from (old.node_id,old.host_id,old.ingress_url,old.fingerprint,old.public_jwk)
        or (not old.active and new.active) then
        raise exception 'PEER_CHANGE_REQUIRES_CEREMONY';
      end if;
      return new;
    end
    $pin$;
    revoke all on function mx13_host.protect_peer_pin() from public;
    create or replace trigger protect_peer_pin before update or delete on mx13_host.peers
      for each row execute function mx13_host.protect_peer_pin();
  `;
}
