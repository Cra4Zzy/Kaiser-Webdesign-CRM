import test from 'node:test';
import assert from 'node:assert/strict';
import { ResumableProjectUpload } from '../../cloud/web/resumable-upload.mjs';

test('default fetch keeps browser global context when requesting upload ticket',async()=>{
 const originalFetch=globalThis.fetch;
 const calls=[];
 globalThis.fetch=function(url,options){
  if(this!==globalThis)throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
  calls.push({url,options});
  return Promise.resolve(new Response(JSON.stringify({
   token:'signed',path:'5/abc-test.mov',endpoint:'https://test.storage.supabase.co/storage/v1/upload/resumable',
   bucket:'kaiser-projects',upload_limit_bytes:50*1024*1024
  }),{status:200,headers:{'Content-Type':'application/json'}}));
 };
 try{
  const fakeFile={name:'IMG_0550.MOV',size:1024,lastModified:1,type:'video/quicktime',slice:()=>new Blob(['x'])};
  const uploader=new ResumableProjectUpload({file:fakeFile,projectId:5,memberId:2,maxBytes:50*1024*1024,storage:null});
  const ticket=await uploader._signed();
  assert.equal(ticket.bucket,'kaiser-projects');
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'/api/project-files/sign');
  assert.equal(JSON.parse(calls[0].options.body).name,'IMG_0550.MOV');
 }finally{globalThis.fetch=originalFetch}
});

test('explicit injected fetcher still works for upload tests',async()=>{
 let called=false;
 const fakeFile={name:'sample.zip',size:25,lastModified:1,type:'application/zip',slice:()=>new Blob(['x'])};
 const uploader=new ResumableProjectUpload({file:fakeFile,projectId:7,memberId:1,maxBytes:1024,
  storage:null,fetcher:async()=>{called=true;return Response.json({
   token:'token',path:'7/file',endpoint:'https://test.storage.supabase.co/storage/v1/upload/resumable',
   bucket:'kaiser-projects',upload_limit_bytes:1024
  })}});
 await uploader._signed();
 assert.equal(called,true);
});


test('direct Storage host failure switches to regular Supabase host using signed TUS token',async()=>{
 const file={name:'video.mov',size:1024,lastModified:1,type:'video/quicktime',slice:()=>new Blob(['x'])};
 const calls=[];const direct='https://test.storage.supabase.co/storage/v1/upload/resumable';
 const regular='https://test.supabase.co/storage/v1/upload/resumable';
 const upload=new ResumableProjectUpload({file,projectId:3,memberId:1,maxBytes:5000,storage:null,
  fetcher:async(url,opts)=>{
   calls.push({url,opts});
   if(url===direct)throw new TypeError('Failed to fetch');
   if(url===regular)return new Response('',{status:201,headers:{Location:regular+'/session-id'}});
   throw Error('Unexpected '+url);
  }});
 const location=await upload._create({endpoint:direct,fallback_endpoint:regular,bucket:'kaiser-projects',path:'3/test.mov',token:'signedtoken'});
 assert.equal(location,regular+'/session-id');
 assert.equal(calls.length,2);
 assert.equal(calls[0].opts.headers['x-signature'],'signedtoken');
 assert.equal(calls[1].opts.headers['x-signature'],'signedtoken');
});
test('HTTP auth errors never trigger network fallback',async()=>{
 const file={name:'video.mov',size:1024,lastModified:1,type:'video/quicktime',slice:()=>new Blob(['x'])};
 const calls=[];const direct='https://test.storage.supabase.co/storage/v1/upload/resumable';
 const upload=new ResumableProjectUpload({file,projectId:3,memberId:1,maxBytes:5000,storage:null,
  fetcher:async url=>{calls.push(url);return new Response('Forbidden',{status:403})}});
 await assert.rejects(upload._create({endpoint:direct,fallback_endpoint:'https://test.supabase.co/storage/v1/upload/resumable',bucket:'kaiser-projects',path:'3/test.mov',token:'signedtoken'}),/HTTP 403/);
 assert.equal(calls.length,1);
});
test('signed upload ticket rejects fallback to unrelated origin',async()=>{
 const file={name:'video.mov',size:1024,lastModified:1,type:'video/quicktime',slice:()=>new Blob(['x'])};
 const upload=new ResumableProjectUpload({file,projectId:3,memberId:1,maxBytes:5000,storage:null,
  fetcher:async()=>Response.json({endpoint:'https://test.storage.supabase.co/storage/v1/upload/resumable',
   fallback_endpoint:'https://bad.example.com/storage/v1/upload/resumable',token:'signedtoken',path:'3/test.mov',
   bucket:'kaiser-projects',upload_limit_bytes:5000})});
 await assert.rejects(upload._signed(),/Unsichere alternative/);
});
