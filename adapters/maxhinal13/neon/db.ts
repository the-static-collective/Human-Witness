import {Pool} from '@neondatabase/serverless';
import type {SqlClientLike} from '../src/store.ts';

export function openNeon(connectionString:string, expectedHost:string) {
  const u=new URL(connectionString);
  if(u.protocol!=='postgresql:'||!expectedHost?.endsWith('.neon.tech')||
    u.hostname!==expectedHost||!u.username||!u.password||u.hash)
    throw Error('PILOT_DATABASE_ENDPOINT_MISMATCH');
  // The official driver uses an authenticated WSS connection to Neon.
  const pool=new Pool({connectionString,connectionTimeoutMillis:10_000,max:3,statement_timeout:12_000});
  const sql:SqlClientLike={
    unsafe:async(query,args)=>(await pool.query(query,args)).rows,
    begin:async fn=>{
      const c=await pool.connect();
      try{
        await c.query('begin');
        const result=await fn({unsafe:async(query,args)=>(await c.query(query,args)).rows});
        await c.query('commit');
        return result;
      } catch(e) {
        try{await c.query('rollback');}catch{/* preserve original error */}
        throw e;
      } finally {c.release();}
    },
  };
  pool.on('error',()=>{ /* A background idle pool error must not expose credentials. */ });
  return {sql,close:()=>pool.end()};
}
