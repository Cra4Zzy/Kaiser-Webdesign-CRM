// Same-origin TUS proxy: streams chunks from Cloudflare Pages to private Supabase Storage.
// Every request requires a valid CRM session (enforced by the route) and project access.
// No arbitrary URL forwarding; upload session links are HMAC-signed and expire.
const BUCKET='kaiser-projects';
const MAX_CHUNK=6*1024*1024;
const MAX_TTL=23*60*60;
const fail=(status,message)=>Object.assign(new Error(message),{status});
const respond=(body,status=200)=>new Response(JSON.stringify({error:body}),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
const projectId=v=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw fail(400,'Projekt-ID ungültig.');return n};
const b64=v=>{const dec=atob(v);return new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(dec,c=>c.charCodeAt(0)))};
const key=async secret=>crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
const hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('');
const sig=async(secret,parts)=>hex(await crypto.subtle.sign('HMAC',await key(secret),new TextEncoder().encode(parts)));
const same=(a,b)=>{if(a.length!==b.length)return false;let n=0;for(let i=0;i<a.length;i++)n|=a.charCodeAt(i)^b.charCodeAt(i);return n===0};
const TUS_PATH='/storage/v1/upload/resumable';
const parseId=location=>{
 const u=new URL(location),prefix=TUS_PATH+'/';
 if(!u.pathname.startsWith(prefix)||u.search||u.hash)throw fail(502,'Supabase hat eine ungültige Upload-Sitzung zurückgegeben.');
 const id=u.pathname.slice(prefix.length);
 if(!/^[a-zA-Z0-9_-]{10,256}$/.test(id))throw fail(502,'Ungültige Upload-Sitzung.');
 return id;
};
const trustedLocation=(location,c)=>{
 const url=new URL(location,c.url+TUS_PATH),origin=new URL(c.url).origin;
 const project=new URL(c.url).hostname.replace(/\.supabase\.co$/,'');
 if(url.origin!==origin&&url.origin!=='https://'+project+'.storage.supabase.co')
  throw fail(502,'Storage antwortet von einer unerwarteten Adresse.');
 return parseId(url.href);
};
const props=['Tus-Resumable','Upload-Offset','Upload-Length','Location'];
function safeResponse(response,location){
 const headers=new Headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
 for(const h of props)if(response.headers.has(h))headers.set(h,response.headers.get(h));
 if(location)headers.set('Location',location);
 return new Response(null,{status:response.status,headers});
}
export async function handleTusProxy({req,c,projects,env={}}){
 try{
  const url=new URL(req.url),method=req.method,project=projectId(url.searchParams.get('project'));
  if(!projects.some(p=>Number(p.id)===project))throw fail(404,'Projekt nicht gefunden.');
  if(req.headers.get('Origin')!==url.origin&&method!=='HEAD')throw fail(403,'Ungültiger Anfrageursprung.');
  if(!['POST','PATCH','HEAD'].includes(method))throw fail(405,'Methode nicht erlaubt.');
  const signature=req.headers.get('x-signature');
  if(!signature||signature.length>8000||signature.length<10)throw fail(400,'Sicheres Upload-Ticket fehlt.');
  // This is a trusted Cloudflare-to-Supabase connection. A new sb_secret_* key
  // is NOT a JWT: send it via apikey only. Older service_role JWTs also support
  // Authorization: Bearer, but never forward either key to the browser.
  const headers=new Headers({'Tus-Resumable':'1.0.0','apikey':c.secret});
  if(!c.secret.startsWith('sb_secret_'))headers.set('Authorization','Bearer '+c.secret);
  const base=c.url+TUS_PATH;
  let dest=base;
  if(method==='POST'){
   const length=Number(req.headers.get('Upload-Length'));
   const maxMb=Number(env.CRM_UPLOAD_LIMIT_MB);
   const maxBytes=(Number.isInteger(maxMb)&&maxMb>=1?Math.min(maxMb,500):50)*1024*1024;
   if(!Number.isSafeInteger(length)||length<1||length>maxBytes)throw fail(413,'Datei überschreitet das eingestellte Upload-Limit.');
   const raw=req.headers.get('Upload-Metadata')||'';
   const meta=Object.fromEntries(raw.split(',').filter(Boolean).map(part=>{
    const i=part.indexOf(' ');if(i<1)return ['', ''];return [part.slice(0,i),b64(part.slice(i+1))];
   }));
   if(meta.bucketName!==BUCKET||!new RegExp('^'+project+'/[A-Za-z0-9._-]{1,160}$').test(meta.objectName||''))
    throw fail(403,'Upload-Ziel gehört nicht zum gewählten Projekt.');
   if((meta.objectName||'').includes('..'))throw fail(403,'Ungültiger Dateiname.');
   headers.set('Upload-Length',String(length));
   headers.set('Upload-Metadata',raw);
  }else{
   const id=url.searchParams.get('id')||'',expires=Number(url.searchParams.get('expires')),signed=url.searchParams.get('sig')||'';
   if(!/^[a-zA-Z0-9_-]{10,256}$/.test(id)||!Number.isSafeInteger(expires)||
      expires<Math.floor(Date.now()/1000)||expires>Math.floor(Date.now()/1000)+MAX_TTL||
      !/^[a-f0-9]{64}$/.test(signed))throw fail(403,'Upload-Sitzung ungültig oder abgelaufen.');
   const expected=await sig(c.secret,project+'|'+id+'|'+expires);
   if(!same(expected,signed))throw fail(403,'Upload-Sitzung wurde nicht autorisiert.');
   dest=base+'/'+id;
   if(method==='PATCH'){
    const offset=Number(req.headers.get('Upload-Offset'));
    const bytes=Number(req.headers.get('Content-Length'));
    if(!Number.isSafeInteger(offset)||offset<0||
       (req.headers.has('Content-Length')&&(!Number.isSafeInteger(bytes)||bytes<0||bytes>MAX_CHUNK)))
      throw fail(413,'Ungültiger Upload-Block.');
    if(req.headers.get('Content-Type')!=='application/offset+octet-stream')
      throw fail(415,'Falscher Upload-Inhaltstyp.');
    headers.set('Upload-Offset',String(offset));
    headers.set('Content-Type','application/offset+octet-stream');
   }
  }
  let response;
  try{
   response=await fetch(dest,{method,headers,body:method==='PATCH'?req.body:undefined,redirect:'manual'});
  }catch(e){console.error('CRM TUS proxy upstream',e.name);throw fail(502,'Der CRM-Server konnte Supabase Storage nicht erreichen.');}
  if(response.status>=300&&response.status<400)throw fail(502,'Supabase Storage hat umgeleitet.');
  if(method==='POST'&&response.status===201){
   const location=response.headers.get('Location');
   if(!location)throw fail(502,'Storage hat keine Upload-Sitzung geliefert.');
   const id=trustedLocation(location,c),expiry=Math.floor(Date.now()/1000)+MAX_TTL;
   const signature=await sig(c.secret,project+'|'+id+'|'+expiry);
   const proxyLocation='/api/project-files/tus?project='+project+'&id='+encodeURIComponent(id)+'&expires='+expiry+'&sig='+signature;
   response.body?.cancel();
   return safeResponse(response,proxyLocation);
  }
  if(!response.ok){
   const status=response.status;
   let info='Supabase Storage: HTTP '+status;
   try{
    const j=await response.json();
    const detail=typeof j?.message==='string'?j.message:typeof j?.error==='string'?j.error:'';
    const code=typeof j?.code==='string'?j.code:typeof j?.errorCode==='string'?j.errorCode:'';
    if(code&&/^[a-zA-Z0-9_-]{1,60}$/.test(code))info+=' ('+code+')';
    if(detail)info+=' · '+detail.replace(/[\u0000-\u001f]/g,' ').slice(0,180);
   }catch{}
   throw fail(status>=400&&status<500?status:502,info);
  }
  response.body?.cancel();
  return safeResponse(response);
 }catch(e){return respond(e.status?e.message:'Upload-Verbindung momentan nicht erreichbar.',e.status||503)}
}
