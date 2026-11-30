'use strict';

// Server-rendered, self-contained API Explorer template. It is built from the
// same live contract object that /api/docs returns, so the page can never
// invent an endpoint or a parameter that the running pool does not expose.

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const GROUPS = [
  {name: 'Live contract', match: (p) => p === '/api/docs' || p === '/api/explorer'},
  {name: 'Dashboard', match: (p) => /^\/api\/(events|status|overview|miners|workers|blocks|payments|coins|config|logs|pool)/.test(p)},
  {name: 'Proof of Internet', match: (p) => p.startsWith('/api/poi/')},
  {name: 'Speed test', match: (p) => p.startsWith('/api/speedtest/')},
  {name: 'Payout and realtime', match: (p) => p.startsWith('/api/payout/') || p.startsWith('/api/realtime/')},
  {name: 'Administration', match: (p) => p.startsWith('/api/admin/')},
];

function groupOf(path) {
  const found = GROUPS.find((g) => g.match(path));
  return found ? found.name : 'Other';
}

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];

function renderParameters(parameters) {
  if (!parameters || !parameters.length) return '<p class="px-note">No parameters.</p>';
  return '<table class="px-table"><thead><tr><th>Name</th><th>In</th><th>Required</th><th>Description</th></tr></thead><tbody>' +
    parameters.map((param) => '<tr><td class="px-mono">' + esc(param.name) + '</td><td>' + esc(param.in) +
      '</td><td>' + (param.required ? 'yes' : 'no') + '</td><td>' + esc(param.description || '') + '</td></tr>').join('') +
    '</tbody></table>';
}

function renderOperation(method, operation) {
  const codes = Object.keys(operation.responses || {});
  const security = operation.security ? 'Requires an authenticated admin session.' : 'Public read/write endpoint.';
  return '<div class="px-operation"><div class="px-op-head"><span class="px-method px-method-' + esc(method) + '">' +
    esc(method.toUpperCase()) + '</span><span class="px-op-summary">' + esc(operation.summary || 'Not Available') +
    '</span></div>' + (operation.description ? '<p class="px-desc">' + esc(operation.description) + '</p>' : '') +
    '<div class="px-meta">' + esc(security) + ' Response codes: ' + esc(codes.join(', ') || 'not declared') + '</div>' +
    renderParameters(operation.parameters) + '</div>';
}

function renderEndpoint(path, spec) {
  const operations = METHODS.filter((method) => spec[method]);
  return '<details class="px-endpoint" id="' + esc(path.replace(/[^A-Za-z0-9]+/g, '-')) + '"><summary><span class="px-path">' +
    esc(path) + '</span><span class="px-badges">' + operations.map((method) => '<span class="px-method px-method-' +
    esc(method) + '">' + esc(method.toUpperCase()) + '</span>').join('') + '</span></summary>' +
    operations.map((method) => renderOperation(method, spec[method])).join('') + '</details>';
}

function renderGroup(name, entries) {
  if (!entries.length) return '';
  return '<section class="px-group"><h2>' + esc(name) + ' <span class="px-count">' + entries.length +
    '</span></h2>' + entries.map(([path, spec]) => renderEndpoint(path, spec)).join('') + '</section>';
}

function renderNotes(doc) {
  const poi = (doc['x_phantomx'] && doc['x_phantomx'].poi) || {};
  const speedtest = (doc['x_phantomx'] && doc['x_phantomx'].speedtest) || {};
  const payout = (doc['x_phantomx'] && doc['x_phantomx'].payout) || {};
  return '<div class="px-grid">' +
    '<div class="px-note-card"><h3>PoI semantics</h3><ul>' +
    '<li>Declared capacity is configuration only: ' + (poi.declared_capacity_authoritative === false ? 'false' : 'not declared') + '.</li>' +
    '<li>Verified pool-observed throughput is authoritative: ' + (poi.verified_throughput_authoritative === true ? 'true' : 'not declared') + '.</li>' +
    '<li>Measured values are pool-observed only: ' + (poi.measured_values_pool_observed_only === true ? 'true' : 'not declared') + '.</li>' +
    '<li>Starting a session is not a contribution; stop revokes pool authority.</li></ul></div>' +
    '<div class="px-note-card"><h3>Speed test</h3><ul>' +
    '<li>Client-supplied values accepted: ' + (speedtest.client_supplied_values_accepted === false ? 'false' : 'not declared') + '.</li>' +
    '<li>Private addresses rejected by default: ' + (speedtest.private_addresses_rejected_by_default === true ? 'true' : 'not declared') + '.</li>' +
    '<li>Local harness exception only; public pools must keep private clients disabled.</li></ul></div>' +
    '<div class="px-note-card"><h3>Payout</h3><ul>' +
    '<li>Batch interval: ' + esc(payout.interval_minutes != null ? payout.interval_minutes + ' minutes' : 'Not Available') + '.</li>' +
    '<li>Maturity: ' + esc(payout.maturity_confirmations != null ? payout.maturity_confirmations + ' confirmations' : 'Not Available') + '.</li>' +
    '<li>Only recorded payouts are returned; no balance is fabricated.</li></ul></div>' +
    '</div>';
}

function renderApiExplorerHtml(doc) {
  const paths = (doc && doc.paths) || {};
  const entries = Object.entries(paths);
  const grouped = GROUPS.map((g) => ({name: g.name, items: entries.filter(([path]) => g.match(path))}))
    .filter((g) => g.items.length);
  const known = new Set(grouped.flatMap((g) => g.items.map(([path]) => path)));
  const other = entries.filter(([path]) => !known.has(path));
  if (other.length) grouped.push({name: 'Other', items: other});

  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>API Explorer - PhantomX MiningPool</title><style>' +
    ':root{--bg:#070b18;--panel:#121a30;--line:rgba(120,160,255,.18);--text:#e8eefc;--muted:#93a4c8;--cyan:#35e0d0;--violet:#8b6cff;--green:#4ddb8b;--amber:#ffcc66}' +
    '*{box-sizing:border-box}body{margin:0;color:var(--text);font:14px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:radial-gradient(900px 480px at 8% -10%,rgba(92,76,255,.28),transparent 60%),radial-gradient(900px 480px at 95% 0%,rgba(24,190,190,.18),transparent 55%),linear-gradient(160deg,#070b18,#0b1124 55%,#070b18)}' +
    '.wrap{max-width:1180px;margin:0 auto;padding:30px 18px 56px}header{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;align-items:center}' +
    'h1{font-size:24px;margin:0;letter-spacing:.2px}h2{font-size:16px;margin:0 0 12px;color:var(--cyan);text-transform:uppercase;letter-spacing:1px}' +
    'h3{font-size:13px;margin:0 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.9px}.sub{color:var(--muted);margin-top:4px}' +
    'a{color:var(--cyan);text-decoration:none}a:hover{text-decoration:underline}.links{display:flex;gap:10px;flex-wrap:wrap}' +
    '.card{background:rgba(18,26,48,.86);border:1px solid var(--line);border-radius:16px;padding:18px;margin-top:18px;backdrop-filter:blur(10px)}' +
    '.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}@media(max-width:820px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}' +
    '.stat{border:1px solid var(--line);border-radius:12px;padding:12px;background:rgba(7,11,24,.6)}.stat b{display:block;font-size:18px;margin-top:4px;overflow-wrap:anywhere}' +
    'input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:rgba(7,11,24,.75);color:var(--text);font:inherit;outline:none}input:focus{border-color:var(--cyan)}' +
    '.px-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}@media(max-width:980px){.px-grid{grid-template-columns:1fr}}' +
    '.px-note-card{border:1px solid var(--line);border-radius:12px;padding:14px;background:rgba(7,11,24,.55)}.px-note-card ul{margin:0;padding-left:18px;color:var(--muted)}' +
    '.px-group{margin-top:22px}.px-count{color:var(--muted);font-size:12px}.px-endpoint{border:1px solid var(--line);border-radius:12px;margin-bottom:8px;background:rgba(7,11,24,.5)}' +
    '.px-endpoint summary{cursor:pointer;padding:12px 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.px-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}' +
    '.px-badges{display:flex;gap:6px;margin-left:auto}.px-method{font:600 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace;padding:5px 7px;border-radius:6px;border:1px solid var(--line);color:var(--muted)}' +
    '.px-method-get{color:var(--green);border-color:rgba(77,219,139,.4)}.px-method-post{color:var(--cyan);border-color:rgba(53,224,208,.4)}' +
    '.px-method-put,.px-method-patch{color:var(--amber);border-color:rgba(255,204,102,.4)}.px-method-delete{color:#ff6b7d;border-color:rgba(255,107,125,.4)}' +
    '.px-operation{padding:12px 14px;border-top:1px solid var(--line)}.px-op-head{display:flex;gap:8px;align-items:center}.px-op-summary{font-weight:600}' +
    '.px-desc,.px-note{color:var(--muted);margin:8px 0}.px-meta{color:var(--muted);font-size:12px;margin-bottom:8px}' +
    '.px-table{width:100%;border-collapse:collapse;font-size:12px}.px-table th,.px-table td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}' +
    '.px-table th{color:var(--muted);font-weight:600}.px-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.px-empty{color:var(--amber);padding:10px 0}' +
    'footer{color:var(--muted);font-size:12px;margin-top:28px}' +
    '</style></head><body><div class="wrap"><header><div><h1>API Explorer</h1><div class="sub">' + esc((doc.info && doc.info.description) || 'Live HTTP API contract') +
    '</div></div><div class="links"><a href="/api/docs?format=json">Raw OpenAPI JSON</a><a href="/getting-started">Getting Started</a><a href="/">Dashboard</a></div></header>' +
    '<div class="card"><div class="stats"><div class="stat">Title<b>' + esc((doc.info && doc.info.title) || 'Not Available') + '</b></div>' +
    '<div class="stat">OpenAPI<b>' + esc(doc.openapi || 'Not Available') + '</b></div>' +
    '<div class="stat">Version<b>' + esc((doc.info && doc.info.version) || 'Not Available') + '</b></div>' +
    '<div class="stat">Endpoints<b>' + entries.length + '</b></div></div></div>' +
    '<div class="card"><h3>Filter endpoints</h3><input id="px-filter" type="search" placeholder="Filter by path, method, or summary" autocomplete="off">' +
    '<div class="px-note">Open a row to see parameters and response codes. This page is rendered from the running pool contract; it is not a mocked template.</div>' +
    '<div id="px-groups">' + grouped.map((g) => renderGroup(g.name, g.items)).join('') + '</div><div id="px-empty" class="px-empty" hidden>No endpoint matches this filter.</div></div>' +
    '<div class="card">' + renderNotes(doc) + '</div>' +
    '<footer>Only endpoints returned by <span class="px-mono">/api/docs</span> are shown. Admin endpoints require the session cookie created by <span class="px-mono">/api/admin/login</span>. No secret is displayed here.</footer></div>' +
    '<script>(function(){var input=document.getElementById("px-filter"),details=Array.prototype.slice.call(document.querySelectorAll(".px-endpoint")),empty=document.getElementById("px-empty");' +
    'input.addEventListener("input",function(){var q=input.value.trim().toLowerCase(),visible=0;details.forEach(function(d){var hit=d.textContent.toLowerCase().indexOf(q)>=0;d.hidden=!hit;if(hit)visible++;});' +
    'document.querySelectorAll(".px-group").forEach(function(g){var any=Array.prototype.slice.call(g.querySelectorAll(".px-endpoint")).some(function(d){return !d.hidden;});g.hidden=!any;});empty.hidden=visible!==0;});})();</script>' +
    '</body></html>';
}

module.exports = {renderApiExplorerHtml};
