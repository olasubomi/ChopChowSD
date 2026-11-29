// Read-only URL validation; no database credentials or writes.
const fs = require('node:fs');
const targets = require('./media-audit-targets.json');
const inventory = JSON.parse(fs.readFileSync('cloudinary-inventory.json', 'utf8'));
if (!inventory.complete || inventory.cloud_name !== 'duqjwgsfe') throw Error('Unexpected inventory');
const matches = new Map();
for (const asset of inventory.assets) {
  if (asset.resource_type !== 'image') continue;
  const id = asset.public_id.split('/').pop();
  if (!matches.has(id)) matches.set(id, []);
  matches.get(id).push(asset);
}
async function validate(id) {
  const candidates = matches.get(id) || [];
  if (candidates.length !== 1) return {id, status: candidates.length ? 'ambiguous' : 'missing'};
  const url = candidates[0].secure_url;
  if (typeof url !== 'string' || !url.startsWith('https://res.cloudinary.com/duqjwgsfe/image/upload/')) return {id, status:'unexpected-url'};
  for (let attempt=0; attempt<3; attempt++) {
    try {
      const response = await fetch(url, {method:'GET', headers:{Range:'bytes=0-1023'}, redirect:'error', signal:AbortSignal.timeout(15000)});
      const type = response.headers.get('content-type') || '';
      await response.body?.cancel();
      if ([429,500,502,503,504].includes(response.status) && attempt<2) { await new Promise(r=>setTimeout(r,1000*(attempt+1))); continue; }
      return {id,url,httpStatus:response.status,contentType:type,status:response.ok && type.startsWith('image/') ? 'valid':'invalid'};
    } catch {
      if (attempt===2) return {id,url,status:'network-error'};
    }
  }
}
(async()=>{
  const results=[];
  for(let i=0;i<targets.length;i+=5) results.push(...await Promise.all(targets.slice(i,i+5).map(validate)));
  const counts=Object.create(null);
  for(const row of results) counts[row.status]=(counts[row.status]||0)+1;
  fs.writeFileSync('cloudinary-url-validation.json',JSON.stringify({generated_at:new Date().toISOString(),counts,results},null,2),{mode:0o600});
  console.log('[url-validation]',JSON.stringify(counts));
})().catch(()=>{console.error('[url-validation] failed');process.exitCode=1;});
