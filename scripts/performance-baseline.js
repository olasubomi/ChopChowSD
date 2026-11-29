// Read-only public endpoint benchmark. Never print response bodies or credentials.
const { performance } = require("node:perf_hooks");
const endpoints = [
  ["homepage", "/"],
  ["marketplace", "/marketplace"],
  ["meals", "/api/items/1?type=Meal&state=Public&limit=4&item_price=1"],
  ["products", "/api/items/1?type=Product&status=Public&limit=4&item_price=1"],
  ["search", "/api/items/filter/rice"],
];
const environments = {
  production: ["https://chopchow.app", "https://chopchowsd.onrender.com"],
  staging: ["https://staging.chopchow.app", "https://chopchowserver2.onrender.com"],
};
async function sample(url) {
  const start = performance.now();
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(90000)});
    const headersMs = Math.round(performance.now() - start);
    const body = await response.arrayBuffer();
    return {status: response.status, headersMs, totalMs: Math.round(performance.now()-start), decodedBytes: body.byteLength, contentType: response.headers.get("content-type")};
  } catch (error) {
    return {error: error.name, totalMs: Math.round(performance.now()-start)};
  }
}
async function main() {
  const report = {timestamp: new Date().toISOString(), environments: {}};
  for (const [name, origins] of Object.entries(environments)) {
    const results = {};
    for (const [label,path] of endpoints) {
      const url = new URL(path, origins[path.startsWith("/api/") ? 1 : 0]);
      const samples = [];
      for (let i=0;i<3;i++) {
        samples.push(await sample(url));
        await new Promise(resolve=>setTimeout(resolve,500));
      }
      results[label] = samples;
    }
    report.environments[name] = results;
  }
  console.log(JSON.stringify(report,null,2));
  require("node:fs").writeFileSync("performance-baseline.json", JSON.stringify(report,null,2));
  if (Object.values(report.environments).some(results=>Object.values(results).some(samples=>samples.some(s=>s.error || s.status<200 || s.status>=300)))) process.exitCode=1;
}
main().catch(error=>{console.error(error.name);process.exitCode=1;});
