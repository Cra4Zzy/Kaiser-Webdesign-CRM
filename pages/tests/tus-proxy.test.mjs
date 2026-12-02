import test from 'node:test';
import assert from 'node:assert/strict';
import {onRequest} from '../../functions/api/[[path]].js';
import {ResumableProjectUpload} from '../../cloud/web/resumable-upload.mjs';
const projectHost='https://test.supabase.co';
const origin='https://crm.example.com';
const session='123e4567-e89b-12d3-a456-426614174000';
const snapshot={revision:'r1',session:{role:'staff',member_id:2},projects:[{id:11,name:'Kundenprojekt'}],
 companies:[],deals:[],contacts:[],appointments:[],tasks:[],activities:[],crm_members:[]};
const env={SUPABASE_URL:projectHost,SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',SUPABASE_SECRET_KEY:'sb_secret_test_long_key_for_hmac'};
const meta=(id=11)=>Object.entries({bucketName:'kaiser-projects',objectName:id+'/1796216976423-08f5218a-IMG_0551.MOV',contentType:'video/quicktime'}).map(([k,v])=>k+' '+btoa(v)).join(',');
const req=(path,method,headers={},body)=>new Request(origin+path,{
 method,headers:{cookie:'__Host-kaiser_session=authorized',...(method!=='HEAD'?{origin}:{}),...headers},body,
 ...(body?{duplex:'half'}:{})
});
function mockStorage(){
 const calls=[];
 const original=globalThis.fetch;
 globalThis.fetch=async (url,options={})=>{
  const u=new URL(url),p=u.pathname;
  calls.push({path:p,method:options.method,headers:options.headers,body:options.body});
  if(p==='/auth/v1/user')return Response.json({id:'123e4567-e89b-12d3-a456-426614174001'});
  if(p==='/rest/v1/rpc/kaiser_pages_read')return Response.json(snapshot);
  if(p==='/storage/v1/upload/resumable')return new Response(null,{status:201,headers:{Location:projectHost+'/storage/v1/upload/resumable/'+session,'Tus-Resumable':'1.0.0'}});
  if(p==='/storage/v1/upload/resumable/'+session){
   if(options.method==='HEAD')return new Response(null,{status:200,headers:{'Upload-Offset':'0','Tus-Resumable':'1.0.0'}});
   if(options.method==='PATCH')return new Response(null,{status:204,headers:{'Upload-Offset':'10','Tus-Resumable':'1.0.0'}});
  }
  throw Error('Unexpected mocked upstream URL '+url);
 };
 return {calls,restore:()=>{globalThis.fetch=original}};
}
test('POST uploads using authenticated CRM origin and returns signed same-origin Location',async()=>{
 const m=mockStorage();
 try{
  const result=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Tus-Resumable':'1.0.0','Upload-Length':'10','Upload-Metadata':meta()
  })});
  assert.equal(result.status,201,await result.text());
  const loc=result.headers.get('Location');
  assert.match(loc,/^\/api\/project-files\/tus\?project=11&id=/);
  assert.match(loc,/sig=[a-f0-9]{64}/);
  const remote=m.calls.find(c=>c.path==='/storage/v1/upload/resumable');
  assert.equal(remote.method,'POST');
  assert.equal(remote.headers.get('apikey'),env.SUPABASE_SECRET_KEY);
  assert.equal(remote.headers.get('Authorization'),null,'New secret key must not be used as Bearer JWT');
  assert.equal(remote.headers.get('x-signature'),null,'Do not forward invalid signed-JWS token to upstream');
  assert.equal(result.headers.get('apikey'),null,'Never expose elevated key to browsers');
  assert.equal(result.headers.get('Authorization'),null);
  assert.equal(remote.headers.get('Upload-Metadata'),meta());
 }finally{m.restore()}
});
test('HEAD and PATCH follow verified upload session, stream chunks and retain progress',async()=>{
 const m=mockStorage();
 try{
  const ticket=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Upload-Length':'10','Upload-Metadata':meta()
  })});
  const loc=ticket.headers.get('Location');
  let res=await onRequest({env,request:req(loc,'HEAD',{'x-signature':'signed_upload_token'})});
  assert.equal(res.status,200);assert.equal(res.headers.get('Upload-Offset'),'0');
  res=await onRequest({env,request:req(loc,'PATCH',{'x-signature':'signed_upload_token','Upload-Offset':'0','Content-Type':'application/offset+octet-stream'},new Uint8Array(10))});
  assert.equal(res.status,204);assert.equal(res.headers.get('Upload-Offset'),'10');
  const sent=m.calls.find(c=>c.method==='PATCH'&&c.path.endsWith('/'+session));
  assert.ok(sent?.body,'Body must be streamed to Supabase Storage');
 }finally{m.restore()}
});
test('tampering with signed upload session or project fails before upstream transfer',async()=>{
 const m=mockStorage();
 try{
  const create=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Upload-Length':'10','Upload-Metadata':meta()
  })});
  const location=create.headers.get('Location');
  const url=new URL(location,origin);url.searchParams.set('project','12');
  assert.equal((await onRequest({env,request:req(url.pathname+url.search,'HEAD',{'x-signature':'signed_upload_token'})})).status,404);
  const bad=new URL(location,origin);bad.searchParams.set('sig','0'.repeat(64));
  assert.equal((await onRequest({env,request:req(bad.pathname+bad.search,'HEAD',{'x-signature':'signed_upload_token'})})).status,403);
  const upstream=m.calls.filter(c=>c.path.endsWith('/'+session));
  assert.equal(upstream.length,0);
 }finally{m.restore()}
});
test('project boundary rejects wrong upload-metadata without uploading',async()=>{
 const m=mockStorage();
 try{
  const res=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Upload-Length':'10','Upload-Metadata':meta(12)
  })});
  assert.equal(res.status,403);
  assert.equal(m.calls.some(x=>x.path==='/storage/v1/upload/resumable'),false);
 }finally{m.restore()}
});
test('client uses same-origin proxy and session URL, not external Storage host',async()=>{
 const calls=[],sessionUrl='/api/project-files/tus?project=11&id='+session+'&expires=1799999999&sig='+'a'.repeat(64);
 const fakeFile={name:'IMG_0551.MOV',size:10,lastModified:1,type:'video/quicktime',slice:(a,b)=>new Blob([new Uint8Array(b-a)])};
 const upload=new ResumableProjectUpload({file:fakeFile,projectId:11,memberId:2,maxBytes:50*1024*1024,storage:null,
  fetcher:async(url,opts)=>{
   calls.push({url,opts});
   if(url==='/api/project-files/sign')return Response.json({path:'11/'+fakeFile.name,token:'signed_upload_token',endpoint:'https://test.storage.supabase.co/storage/v1/upload/resumable',bucket:'kaiser-projects',upload_limit_bytes:50*1024*1024,proxy_endpoint:'/api/project-files/tus?project=11'});
   if(url==='/api/project-files/tus?project=11'&&opts.method==='POST')return new Response(null,{status:201,headers:{Location:sessionUrl}});
   if(url===sessionUrl&&opts.method==='PATCH')return new Response(null,{status:204,headers:{'Upload-Offset':'10'}});
   throw Error('Unexpected '+url);
  }});
 const result=await upload.start();
 assert.equal(result.size,10);
 assert.equal(calls.filter(c=>c.url.includes('supabase.co')).length,0);
 assert.equal(calls.filter(c=>c.url.startsWith('/api/project-files/tus')&&c.opts.credentials==='same-origin').length,2);
});

test('all TUS HEAD and PATCH upstream requests authenticate with private key',async()=>{
 const m=mockStorage();
 try{
  const created=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Upload-Length':'10','Upload-Metadata':meta()
  })});
  const loc=created.headers.get('Location');
  await onRequest({env,request:req(loc,'HEAD',{'x-signature':'signed_upload_token'})});
  await onRequest({env,request:req(loc,'PATCH',{'x-signature':'signed_upload_token','Upload-Offset':'0','Content-Type':'application/offset+octet-stream'},new Uint8Array(10))});
  const storage=m.calls.filter(c=>c.path.startsWith('/storage/v1/upload/resumable'));
  assert.equal(storage.length,3);
  for(const call of storage){
   assert.equal(call.headers.get('apikey'),env.SUPABASE_SECRET_KEY);
   assert.equal(call.headers.get('x-signature'),null);
   assert.equal(call.headers.get('Authorization'),null);
  }
 }finally{m.restore()}
});
test('upstream storage error details are passed through to upload client',async()=>{
 const old=globalThis.fetch;
 globalThis.fetch=async (url,options)=>{
  const p=new URL(url).pathname;
  if(p==='/auth/v1/user')return Response.json({id:'123e4567-e89b-12d3-a456-426614174001'});
  if(p==='/rest/v1/rpc/kaiser_pages_read')return Response.json(snapshot);
  if(p==='/storage/v1/upload/resumable')
   return Response.json({statusCode:400,error:'InvalidJWT',message:'Invalid Compact JWS',code:'InvalidJWT'},{status:400});
  throw Error('Unexpected mocked upstream URL '+url);
 };
 try{
  const response=await onRequest({env,request:req('/api/project-files/tus?project=11','POST',{
   'x-signature':'signed_upload_token','Upload-Length':'10','Upload-Metadata':meta()
  })});
  assert.equal(response.status,400);
  const message=(await response.json()).error;
  assert.match(message,/InvalidJWT/);
  assert.match(message,/Invalid Compact JWS/);
 }finally{globalThis.fetch=old}
});
