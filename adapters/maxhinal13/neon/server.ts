import {createServer} from 'node:https';
import type {ServerOptions} from 'node:https';
import {Buffer} from 'node:buffer';
import {handleIngress} from '../src/ingress.ts';
import type {MeshStore} from '../src/store.ts';
import type {NodeId} from '../src/model.ts';

const BODY_LIMIT=1_500_000; // Includes base64 for the protocol's 1 MiB payload.
export function createPrivateIngress(tls:ServerOptions,node:NodeId,store:MeshStore){
  return createServer({...tls,requestTimeout:20_000,headersTimeout:8_000},async(req,res)=>{
    const reply=(status:number,body:unknown)=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','connection':'close'});
      res.end(JSON.stringify(body));
    };
    if(req.method!=='POST'||req.url!=='/mx13-ingress') { reply(404,{error:'NOT_FOUND'});return; }
    if(req.headers['content-type']!=='application/json') { reply(415,{error:'JSON_REQUIRED'});return; }
    let size=0;
    const chunks:Buffer[]=[];
    try {
      for await(const part of req){
        const b=Buffer.from(part); size+=b.length;
        if(size>BODY_LIMIT) { reply(413,{error:'BODY_TOO_LARGE'}); return; }
        chunks.push(b);
      }
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(body?.destination_node_id!==node) { reply(400,{error:'DESTINATION_MISMATCH'});return; }
      reply(200,await handleIngress(body,{store}));
    } catch { if(!res.headersSent) reply(400,{error:'CROSSING_REJECTED'}); }
  });
}
