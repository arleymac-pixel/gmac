/* Budget MAC — stockage local (IndexedDB) et synchronisation Google Drive.
   Fournit window.claude.use('db') avec la même interface que la version Claude,
   pour que l'application fonctionne sans changement, entièrement hors connexion. */
(function(){
'use strict';
const DBNAME='budgetmac',STORE='docs',FILE_NAME='budget-mac-donnees.json';
const docs=new Map();            // path -> {data, u, del}
const listeners=new Set();
let idb=null,ready,notifyTimer=null;

/* ---------- IndexedDB ---------- */
function openIdb(){return new Promise(res=>{
  try{const r=indexedDB.open(DBNAME,1);
    r.onupgradeneeded=()=>r.result.createObjectStore(STORE,{keyPath:'path'});
    r.onsuccess=()=>res(r.result);r.onerror=()=>res(null);}catch(e){res(null)}})}
function loadAll(){return new Promise(res=>{
  if(!idb){try{const s=JSON.parse(localStorage.getItem('budgetmac_docs')||'{}');for(const k in s)docs.set(k,s[k])}catch(e){}return res()}
  const tx=idb.transaction(STORE,'readonly'),q=tx.objectStore(STORE).getAll();
  q.onsuccess=()=>{for(const r of q.result)docs.set(r.path,{data:r.data,u:r.u,del:!!r.del});res()};q.onerror=()=>res()})}
function persist(paths){
  if(!idb){try{localStorage.setItem('budgetmac_docs',JSON.stringify(Object.fromEntries(docs)))}catch(e){}return}
  const tx=idb.transaction(STORE,'readwrite'),st=tx.objectStore(STORE);
  for(const p of paths){const e=docs.get(p);if(e)st.put({path:p,data:e.data,u:e.u,del:e.del})}
}
ready=openIdb().then(d=>{idb=d;return loadAll()});

/* ---------- interface « db » ---------- */
const clone=o=>o==null?o:JSON.parse(JSON.stringify(o));
const snap=(path,e)=>({id:path.split('/').pop(),exists:!!(e&&!e.del),data:()=>e&&!e.del?clone(e.data):undefined,metadata:{fromCache:false,hasPendingWrites:false}});
function notify(){clearTimeout(notifyTimer);notifyTimer=setTimeout(()=>{for(const l of listeners)try{l()}catch(e){console.error(e)}},0)}
function write(path,data,del){const u=Math.max(Date.now(),(docs.get(path)?.u||0)+1);docs.set(path,{data:del?null:clone(data),u,del:!!del});persist([path]);notify();Sync.schedule()}
function docRef(path){return{id:path.split('/').pop(),path,
  get:async()=>{await ready;return snap(path,docs.get(path))},
  set:async d=>{await ready;write(path,d,false)},
  update:async d=>{await ready;const e=docs.get(path);if(!e||e.del)throw{code:'invalid_argument',message:'absent'};write(path,deepMerge(clone(e.data),d),false)},
  delete:async()=>{await ready;write(path,null,true)},
  onSnapshot:(next)=>{const f=()=>next(snap(path,docs.get(path)));listeners.add(f);ready.then(f);return()=>listeners.delete(f)},
  collection:sub=>collRef(path+'/'+sub)}}
function deepMerge(a,b){for(const k in b){if(b[k]&&typeof b[k]==='object'&&!Array.isArray(b[k])&&a[k]&&typeof a[k]==='object')a[k]=deepMerge(a[k],b[k]);else a[k]=b[k]}return a}
function collRef(c){const depth=c.split('/').length+1;const list=()=>[...docs.entries()].filter(([p,e])=>!e.del&&p.startsWith(c+'/')&&p.split('/').length===depth).map(([p,e])=>snap(p,e));
  const q={orderBy:()=>q,limit:()=>q,where:()=>q,
    get:async()=>{await ready;const d=list();return{docs:d,size:d.length,empty:!d.length,metadata:{fromCache:false,hasPendingWrites:false}}},
    onSnapshot:(next)=>{const f=()=>{const d=list();next({docs:d,size:d.length,empty:!d.length,docChanges:()=>[],metadata:{fromCache:false,hasPendingWrites:false}})};listeners.add(f);ready.then(f);return()=>listeners.delete(f)},
    doc:id=>docRef(c+'/'+(id||newId())),
    add:async d=>{await ready;const r=docRef(c+'/'+newId());write(r.path,d,false);return r}};return q}
const newId=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,10);
const db={doc:docRef,collection:collRef};

/* ---------- téléchargements ---------- */
const downloads={save:async({filename,data})=>{const blob=data instanceof Blob?data:new Blob([data],{type:filename.endsWith('.csv')?'text/csv':'application/json'});
  const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=filename;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},2000);return{status:'saved'}}};

window.claude={use:async n=>{await ready;return n==='db'?db:n==='downloads'?downloads:null}};

/* ---------- synchronisation Google Drive ---------- */
const Sync=window.BudgetSync={token:null,exp:0,client:null,busy:false,timer:null,pending:false,
  get linked(){try{return localStorage.getItem('budgetmac_drive')==='1'}catch(e){return false}},
  set linked(v){try{localStorage.setItem('budgetmac_drive',v?'1':'0')}catch(e){}},
  get fileId(){try{return localStorage.getItem('budgetmac_fileid')}catch(e){return null}},
  set fileId(v){try{v?localStorage.setItem('budgetmac_fileid',v):localStorage.removeItem('budgetmac_fileid')}catch(e){}},
  get last(){try{return localStorage.getItem('budgetmac_lastsync')}catch(e){return null}},
  set last(v){try{localStorage.setItem('budgetmac_lastsync',v)}catch(e){}},
  clientId(){return (window.BUDGET_CONFIG&&window.BUDGET_CONFIG.googleClientId)||''},
  status(t,warn){const el=document.getElementById('drive');if(el){el.textContent=t;el.classList.toggle('warn',!!warn)}},
  refresh(){
    if(!this.clientId())return this.status('Enregistré sur cet appareil');
    if(!this.linked)return this.status('Drive non relié · toucher pour relier',1);
    if(!navigator.onLine)return this.status('Hors ligne · enregistré sur l\'appareil');
    if(this.busy)return this.status('Synchronisation Drive…');
    const l=this.last;this.status(l?'Drive à jour · '+new Date(+l).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})+(this.pending?' · modifs à envoyer':''):'Drive relié',this.pending&&!this.tokenOk());
  },
  tokenOk(){return this.token&&Date.now()<this.exp-60000},
  loadGis(){return new Promise((res,rej)=>{if(window.google&&google.accounts&&google.accounts.oauth2)return res();
    const s=document.createElement('script');s.src='https://accounts.google.com/gsi/client';s.async=true;s.onload=()=>res();s.onerror=()=>rej(new Error('gis'));document.head.appendChild(s)})},
  async getToken(interactive){
    if(this.tokenOk())return this.token;
    if(!this.clientId()||!navigator.onLine)return null;
    await this.loadGis();
    return new Promise(res=>{
      this.client=google.accounts.oauth2.initTokenClient({client_id:this.clientId(),scope:'https://www.googleapis.com/auth/drive.file',
        callback:r=>{if(r&&r.access_token){this.token=r.access_token;this.exp=Date.now()+(+r.expires_in||3600)*1000;this.linked=true;res(this.token)}else res(null)},
        error_callback:()=>res(null)});
      try{this.client.requestAccessToken({prompt:interactive&&!this.linked?'consent':''})}catch(e){res(null)}
    });
  },
  async api(url,opt={}){const r=await fetch(url,{...opt,headers:{...(opt.headers||{}),Authorization:'Bearer '+this.token}});if(r.status===401){this.token=null;throw new Error('auth')}if(!r.ok)throw new Error('http '+r.status);return r},
  async findFile(){
    if(this.fileId){try{await this.api('https://www.googleapis.com/drive/v3/files/'+this.fileId+'?fields=id,trashed');return this.fileId}catch(e){if(e.message==='auth')throw e;this.fileId=null}}
    const q=encodeURIComponent("name='"+FILE_NAME+"' and trashed=false");
    const r=await (await this.api('https://www.googleapis.com/drive/v3/files?q='+q+'&fields=files(id,modifiedTime)&orderBy=modifiedTime desc')).json();
    if(r.files&&r.files[0]){this.fileId=r.files[0].id;return this.fileId}
    return null;
  },
  async run(interactive){
    if(this.busy){this.pending=true;return}
    if(!this.clientId())return this.refresh();
    if(!navigator.onLine){this.pending=true;return this.refresh()}
    if(!this.linked&&!interactive)return this.refresh();
    const tok=await this.getToken(interactive);if(!tok){this.status(this.linked?'Drive : toucher pour synchroniser':'Drive non relié · toucher pour relier',1);return}
    this.busy=true;this.pending=false;this.refresh();
    try{
      await ready;
      let id=await this.findFile(),remote={};
      if(id){const t=await (await this.api('https://www.googleapis.com/drive/v3/files/'+id+'?alt=media')).text();try{remote=JSON.parse(t).docs||{}}catch(e){remote={}}}
      // fusion : pour chaque document, la version la plus récente l'emporte
      const changed=[];
      for(const p in remote){const r=remote[p],l=docs.get(p);if(!l||(r.u||0)>(l.u||0)){docs.set(p,{data:r.data,u:r.u||0,del:!!r.del});changed.push(p)}}
      if(changed.length){persist(changed);notify()}
      const out={app:'Budget MAC',format:1,maj:new Date().toISOString(),docs:Object.fromEntries(docs)};
      const body=JSON.stringify(out);
      if(id){await this.api('https://www.googleapis.com/upload/drive/v3/files/'+id+'?uploadType=media',{method:'PATCH',headers:{'Content-Type':'application/json'},body})}
      else{const b='bmac'+Date.now(),meta={name:FILE_NAME,mimeType:'application/json',description:'Données de l\'application Budget MAC (ne pas modifier à la main)'};
        const mp='--'+b+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+'\r\n--'+b+'\r\nContent-Type: application/json\r\n\r\n'+body+'\r\n--'+b+'--';
        const r=await (await this.api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+b},body:mp})).json();this.fileId=r.id}
      this.last=String(Date.now());
    }catch(e){console.warn('sync',e);this.pending=true;this.busy=false;this.status(e.message==='auth'?'Drive : toucher pour synchroniser':'Synchronisation Drive impossible, nouvel essai plus tard',1);return}
    this.busy=false;this.refresh();
    if(this.pending)this.schedule();
  },
  schedule(){this.pending=true;clearTimeout(this.timer);this.timer=setTimeout(()=>this.run(false),8000);this.refresh()},
  unlink(){this.linked=false;this.token=null;this.fileId=null;this.refresh()}
};
addEventListener('online',()=>Sync.run(false));
addEventListener('offline',()=>Sync.refresh());
setInterval(()=>{if(Sync.linked&&navigator.onLine&&Sync.tokenOk())Sync.run(false)},5*60000);
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&Sync.linked)Sync.run(false)});
// un premier toucher sur la page permet de renouveler l'accès Drive sans fenêtre bloquée
let lastTry=0;
document.addEventListener('pointerdown',()=>{if(Sync.linked&&!Sync.tokenOk()&&navigator.onLine&&Date.now()-lastTry>120000){lastTry=Date.now();Sync.run(true)}},{passive:true});
document.addEventListener('DOMContentLoaded',()=>{
  const el=document.getElementById('drive');if(el)el.addEventListener('click',()=>Sync.run(true));
  Sync.refresh();ready.then(()=>{if(Sync.linked)Sync.run(false)});
});
})();
