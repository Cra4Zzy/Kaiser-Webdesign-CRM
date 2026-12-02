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
