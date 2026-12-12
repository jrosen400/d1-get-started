// Rosen Home service worker: pages network-first (so updates arrive on their own), offline fallback from cache.
const VERSION='rh-202612121510';
const CORE=['/','/index.html','/manifest.webmanifest','/icon-192.png','/icon-512.png'];
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(VERSION).then(c=>c.addAll(CORE).catch(()=>{})))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==VERSION).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const r=e.request,u=new URL(r.url);
 if(r.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/')||u.pathname.startsWith('/cdn-cgi/'))return;
 const isPage=r.mode==='navigate';
 e.respondWith((async()=>{const c=await caches.open(VERSION);
  try{const net=await Promise.race([isPage?fetch(r):fetch(r,{cache:'no-store'}),new Promise((_,no)=>setTimeout(()=>no(new Error('slow')),isPage?4000:8000))]);
   if(net&&net.ok&&net.type==='basic'&&!net.redirected)c.put(isPage?'/index.html':r,net.clone());return net}
  catch(err){const hit=await c.match(isPage?'/index.html':r);if(hit)return hit;throw err}})())});
