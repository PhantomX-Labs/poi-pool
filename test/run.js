'use strict';
const {spawnSync} = require('child_process');
const path = require('path');

const tests = ['algorithm.test.js', 'stratum.test.js', 'solo.test.js', 'db.test.js', 'db-sqlite.test.js', 'network.test.js', 'ui.test.js', 'api-docs.test.js', 'poi-session-metrics.test.js', 'poi-share-interval.test.js', 'poi-capacity-update.test.js', 'speedtest.test.js', 'poi-certificate.test.js', 'poi-block-finality.test.js', 'poi-block-sync.test.js', 'poi-rpc-protocol.test.js', 'poi-payout.test.js', 'poi-measurement-attest.test.js', 'poi-difficulty.test.js', 'poi-tokenless.test.js', 'poi-public-config.test.js', 'security-services.test.js', 'security-audit.test.js', 'security-admission.test.js'];
let failed = 0;
for (const t of tests) {
  console.log(`\n>>> node test/${t}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, t)], {stdio: 'inherit'});
  if (r.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
