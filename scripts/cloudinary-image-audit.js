// Read-only, explicitly invoked maintenance utility.
const cloudinary = require('cloudinary').v2;
const fs = require('node:fs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function retry(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      if (![429, 420, 500, 502, 503, 504].includes(Number(error.http_code)) || attempt >= 5) throw error;
      await sleep(Math.min(60000, 2000 * 2 ** attempt));
    }
  }
}
async function audit() {
  if (process.env.MEDIA_AUDIT_READ_ONLY !== 'true') throw new Error('Explicit read-only audit opt-in required');
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_KEY, CLOUDINARY_SECRET } = process.env;
  const missing = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_KEY', 'CLOUDINARY_SECRET'].filter(name => !process.env[name]?.trim());
  if (missing.length) {
    console.error('[media-audit] missing configuration:', missing.join(', '));
    throw new Error('Missing Cloudinary configuration');
  }
  cloudinary.config({cloud_name:CLOUDINARY_CLOUD_NAME,api_key:CLOUDINARY_KEY,api_secret:CLOUDINARY_SECRET});
  const assets = new Map(), cursors = new Set();
  let cursor, pages = 0;
  do {
    const result = await retry(() => {
      let query = cloudinary.search.expression('resource_type:image OR resource_type:video OR resource_type:raw').sort_by('public_id','asc').max_results(100).with_field('context').with_field('tags');
      if (cursor) query = query.next_cursor(cursor);
      return query.execute();
    });
    for (const a of result.resources || []) {
      const key = a.asset_id || [a.resource_type,a.type,a.public_id].join(':');
      assets.set(key, {asset_id:a.asset_id,public_id:a.public_id,resource_type:a.resource_type,type:a.type,format:a.format,asset_folder:a.asset_folder,folder:a.folder,filename:a.filename,created_at:a.created_at,secure_url:a.secure_url,context:a.context,tags:a.tags});
    }
    cursor = result.next_cursor;
    if (cursor && cursors.has(cursor)) throw new Error('Repeated pagination cursor');
    if (cursor) cursors.add(cursor);
    pages++;
    console.log('[media-audit] page', pages, 'unique assets', assets.size);
    if (cursor) await sleep(500);
  } while (cursor);
  const report = {cloud_name:CLOUDINARY_CLOUD_NAME,generated_at:new Date().toISOString(),count:assets.size,pages,complete:true,assets:[...assets.values()]};
  fs.writeFileSync('cloudinary-inventory.json',JSON.stringify(report,null,2),{mode:0o600});
  console.log('[media-audit] complete',JSON.stringify({count:report.count,pages}));
}
audit().catch(error => {
  const detail = error?.error || error || {};
  const status = Number(detail.http_code || error?.http_code || detail.statusCode || error?.statusCode) || null;
  const message = String(detail.message || error?.message || '');
  // Report diagnostic categories only; never print raw provider responses or credential values.
  const patterns = [
    ['missing configuration', /missing cloudinary configuration/i],
    ['invalid cloud name', /cloud[_ ]name|unknown cloud/i],
    ['authentication rejected', /unauthoriz|authentication|invalid api|unknown api|signature|api[_ ]key|api[_ ]secret/i],
    ['permission denied', /forbidden|permission|not allowed|access denied/i],
    ['invalid search request', /expression|search|sort_by|invalid (?:field|parameter|query)|bad request/i],
    ['network or timeout', /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|socket|certificate/i],
    ['pagination error', /pagination cursor/i]
  ];
  const category = patterns.find(([, pattern]) => pattern.test(message))?.[0] || 'unclassified provider or SDK error';
  const code = String(detail.code || error?.code || '');
  console.error('[media-audit] failed', JSON.stringify({
    status,
    category,
    code: /^[A-Z][A-Z_0-9]{1,39}$/.test(code) ? code : null
  }));
  process.exitCode = 1;
});
