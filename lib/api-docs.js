'use strict';

// Live OpenAPI contract for every HTTP API exposed by the pool dashboard
// server. It is returned by GET /api/docs so operators and clients can read
// the current contract from the running service instead of a stale document.

const responses = (extra = {}) => ({
  '200': {description: 'Successful response'},
  '400': {description: 'Invalid request'},
  '401': {description: 'Authentication required'},
  '403': {description: 'Forbidden by policy or visibility setting'},
  '404': {description: 'Not found'},
  '429': {description: 'Rate limited'},
  ...extra,
});

const query = (name, description, required = false, schema = {type: 'string'}) => ({name, in: 'query', required, schema, description});
const pathParam = (name, description) => ({name, in: 'path', required: true, schema: {type: 'string'}, description});
const op = (summary, options = {}) => {
  const item = {summary, responses: responses(options.responses)};
  if (options.description) item.description = options.description;
  if (options.parameters) item.parameters = options.parameters;
  if (options.requestBody) item.requestBody = options.requestBody;
  if (options.security) item.security = options.security;
  return item;
};
const get = (summary, options = {}) => ({get: op(summary, options)});
const post = (summary, options = {}) => ({post: op(summary, options)});
const getPost = (getSummary, postSummary, options = {}) => ({
  get: op(getSummary, options.get || {}),
  post: op(postSummary, options.post || {}),
});
const sse = (summary, description) => ({
  get: {
    summary,
    description,
    responses: {
      '200': {description: 'Server-sent event stream', content: {'text/event-stream': {schema: {type: 'string'}}}},
      '429': {description: 'Connection limit exceeded'},
    },
  },
});
const jsonBody = (description, properties) => ({
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        description,
        properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, {type: value}])),
      },
    },
  },
});

const adminSecurity = [{cookieAuth: []}];

const paths = {
  '/api/docs': get('Return this live OpenAPI contract', {
    description: 'Machine-readable documentation of all public, PoI, speedtest, payout, realtime, and admin HTTP endpoints. Browser requests that accept text/html receive the rendered API Explorer instead; pass ?format=json to force the JSON contract.',
  }),
  '/api/explorer': get('Rendered API Explorer template', {
    description: 'Self-contained HTML view built from this live contract. It lists every endpoint with method, parameters, and response codes; it is not a mock or a separate stale specification.',
  }),
  '/api/events': sse('Global realtime event stream', 'Public SSE stream. Events are sanitized before broadcast and carry sequence ids.'),
  '/api/status': get('Pool and daemon status', {
    description: 'Public status snapshot. In PoI mode hashrate and difficulty stay unavailable; PoI Power is the aggregate verified pool-observed throughput in binary byte units, while declared capacity is configuration only. Measured fields are pool-verified and never accepted from a wallet. Current effort is elapsed time divided by the target block interval and may exceed 100% (90s/100s = 90%, 110s/100s = 110%).',
  }),
  '/api/overview': get('Aggregated dashboard overview', {parameters: []}),
  '/api/miners': get('List miners for the active coin', {
    parameters: [query('limit', 'Maximum rows, capped by the server'), query('offset', 'Pagination offset'), query('q', 'Address or miner search text')],
  }),
  '/api/workers': get('List workers for the active coin', {
    description: 'PoI workers are merged from poi_workers/poi_shares with real declared capacity, contribution shares, and units; hashrate stays null.',
    parameters: [query('limit', 'Maximum rows, capped by the server'), query('offset', 'Pagination offset'), query('q', 'Worker search text')],
  }),
  '/api/blocks': get('List recent pool blocks', {
    description: 'Newest-first by height DESC then ts DESC, never timestamp alone. Includes finalized pool-authorized PhantomX blocks backfilled from real node bindings; PoI rows expose finality_status (BFT-finalized) and bft_role (finalization attestation only) as separate fields, never concatenated.',
    parameters: [query('limit', 'Maximum rows, capped by the server'), query('offset', 'Pagination offset')],
  }),
  '/api/payments': get('List recent payments', {
    description: 'Only payouts recorded by the backend payout engine are returned; no balance or transaction is fabricated.',
    parameters: [query('limit', 'Maximum rows, capped by the server'), query('offset', 'Pagination offset')],
  }),
  '/api/coins': get('List public coin configuration for dashboard selectors', {
    description: 'This API remains for coin selectors. There is no separate public coin page or coin dashboard route.',
  }),
  '/api/config': get('Get admin-safe pool configuration', {
    description: 'Requires an authenticated admin session. Host paths, credentials, and RPC secrets are never returned.',
    security: adminSecurity,
  }),
  '/api/logs': get('Read the pooled log tail', {security: adminSecurity, parameters: [query('lines', 'Optional number of lines')]}),

  '/api/pool/{symbol}': get('Per-coin public pool summary', {parameters: [pathParam('symbol', 'Coin symbol or configured id')]}),
  '/api/pool/{symbol}/miners': get('Per-coin miner list', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('limit', 'Rows per page'), query('offset', 'Pagination offset'), query('q', 'Search text'), query('sort', 'Sort field')],
  }),
  '/api/pool/{symbol}/workers': get('Per-coin worker list', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('limit', 'Rows per page'), query('offset', 'Pagination offset'), query('q', 'Search text'), query('sort', 'Sort field'), query('status', 'Worker status filter'), query('address', 'Wallet address filter')],
  }),
  '/api/pool/{symbol}/blocks': get('Per-coin block list', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('limit', 'Rows per page'), query('offset', 'Pagination offset')],
  }),
  '/api/pool/{symbol}/payments': get('Per-coin payment history', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('limit', 'Rows per page'), query('offset', 'Pagination offset'), query('address', 'Wallet address filter')],
  }),
  '/api/pool/{symbol}/leaderboard': get('Per-coin leaderboard', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('type', 'Leaderboard type'), query('limit', 'Rows per page')],
  }),
  '/api/pool/{symbol}/hashrate': get('Per-coin hashrate series', {
    description: 'In PoI mode this series is not used as contribution proof; use /api/poi/series instead.',
    parameters: [pathParam('symbol', 'Coin symbol or id'), query('range', 'Series range, for example 1h or 24h')],
  }),
  '/api/pool/{symbol}/wallet/{address}': get('Per-coin wallet statistics', {
    description: 'Returns real PoI worker/contribution data, immature_balance derived from finalized pool blocks below 100 confirmations, paid from recorded successful sendmany payments, pending_balance from the recorded payout ledger, and the 10-minute payout_schedule. Hashrate stays null in PoI mode.',
    parameters: [pathParam('symbol', 'Coin symbol or id'), pathParam('address', 'Wallet address')],
  }),
  '/api/pool/{symbol}/wallet/{address}/hashrate': get('Per-coin wallet hashrate series', {
    parameters: [pathParam('symbol', 'Coin symbol or id'), pathParam('address', 'Wallet address'), query('range', 'Series range'), query('worker', 'Optional worker filter')],
  }),
  '/api/pool/{symbol}/events': sse('Per-coin realtime event stream', 'Coin-scoped SSE stream with sanitized public events and sequence ids.'),

  '/api/poi/info': get('PoI protocol information', {
    description: 'Pool-level PoI mode, epoch, reward model, verifier quorum, BFT finalization role, verified throughput units, current worker_protocol version, and canonical worker_id format. Worker access is token-free.',
  }),
  '/api/poi/stats': get('PoI contribution and capacity statistics', {
    description: 'Rolling-window contribution rates live here. Cumulative totals are accounting only and must never be displayed as speed.',
  }),
  '/api/poi/workers': get('List PoI workers', {
    parameters: [query('limit', 'Rows per page'), query('offset', 'Pagination offset')],
  }),
  '/api/poi/worker': get('Get one PoI worker', {
    description: 'Returns configuration-only declared capacity plus verified measurement fields. PoI Power fields are null unless a fresh pool-observed probe exists.',
    parameters: [query('worker_id', 'Full worker id', true)],
  }),
  '/api/poi/series': get('PoI contribution series', {
    parameters: [query('range', 'Series range'), query('coin_id', 'Optional coin id')],
  }),
  '/api/poi/size': get('PoI pool size and active worker capacity', {parameters: [query('coin_id', 'Optional coin id')]}),
  '/api/poi/capacity': post('Legacy declared-capacity field update', {
    description: 'Token-free declared-capacity metadata update. It never authorizes production and never sets measured throughput. protocol_version 2 forbids legacy token fields.',
    requestBody: jsonBody('Declared capacity payload', {protocol_version: 'number', worker_id: 'string', capacity_bytes: 'number', declared_mbps: 'number'}),
  }),
  '/api/poi/register': post('Register a token-free PoI worker', {
    description: 'Registration alone is not a contribution and does not authorize a block-producing session. Workers send only pool_domain, worker_name and payout address metadata; no keystore or pool token is needed.',
    requestBody: jsonBody('Worker registration payload', {protocol_version: 'number', pool_id: 'string', pool_domain: 'string', worker_id: 'string', worker_name: 'string', address: 'string', operator_id: 'string', role: 'string', capacity_bytes: 'number', declared_mbps: 'number'}),
  }),
  '/api/poi/submit': post('Submit an attested PoI contribution share', {
    description: 'A share is accepted only after pool-side freshness, duplicate and rate-limit checks and the unchanged verifier/aggregator/BFT flow. Session authority starts only after a completed contribution interval. No worker token is used.',
    requestBody: jsonBody('PoI share payload', {protocol_version: 'number', pool_id: 'string', worker_id: 'string', epoch: 'number', units: 'number', evidence_hash_hex: 'string'}),
  }),
  '/api/poi/offline': post('Mark a PoI worker offline and revoke its authority', {
    description: 'Stop is idempotent and keyed only by worker_id. It revokes session authority; a later heartbeat cannot re-enable production without a new contribution.',
    requestBody: jsonBody('Offline payload', {protocol_version: 'number', worker_id: 'string'}),
  }),

  '/api/speedtest/config': get('Get the LibreSpeed-compatible probe configuration'),
  '/api/speedtest/session': post('Create a token-free, address-bound measurement session', {
    description: 'The session is bound to an active registered worker_id; no auth token is required. Loopback and private-path sources are rejected by default. Client-supplied download, upload, RTT, or jitter values are never trusted.',
    requestBody: jsonBody('Speedtest session payload', {protocol_version: 'number', worker_id: 'string'}),
  }),
  '/api/speedtest/garbage': get('Download a pool-generated random payload counted by the pool', {
    parameters: [query('session', 'Session id', true), query('ckSize', 'Payload size selector')],
  }),
  '/api/speedtest/empty': getPost('Probe download acknowledgement', 'Upload a discarded body counted by the pool', {
    get: {parameters: [query('session', 'Session id', true)]},
    post: {parameters: [query('session', 'Session id', true)], requestBody: {required: false, content: {'application/octet-stream': {schema: {type: 'string', format: 'binary'}}}}},
  }),
  '/api/speedtest/ping': getPost('Receive a pool-issued ping token', 'Echo the pool-issued ping token for RTT and jitter', {
    get: {parameters: [query('session', 'Session id', true)]},
    post: {parameters: [query('session', 'Session id', true)], requestBody: jsonBody('Ping echo payload', {ping_token: 'string'})},
  }),
  '/api/speedtest/finish': post('Finish and verify a pool-observed measurement', {
    description: 'The pool verifies server-counted bytes and a SHA-256 download receipt chain. It computes download, upload, RTT, jitter, and capacity check itself.',
    requestBody: jsonBody('Measurement finish payload', {protocol_version: 'number', session_id: 'string', worker_id: 'string', download_proof: 'string'}),
  }),

  '/api/payout/status': get('PPLNS payout and PoI reward status', {
    description: 'Rewards are split 90% to PoI contributors and 10% to verifiers. The verifier share is paid directly by the PhantomX chain coinbase; the pool batch distributes only the contributor share held in the pool wallet to registered reward addresses. Only finalized pool blocks with 100 confirmations are eligible. The cycle runs every 10 minutes from the recorded last_run and sends one batched sendmany transaction for all contributor addresses. The fee is per batch: confirmation target 2 costs 0.1 coin, 4 costs 0.01 coin, and 6 costs 0.001 coin; the default is 6. These targets select broadcast priority and do not change the 100-confirmation maturity. There is no pool subsidy and no PoW subsidy for PoI blocks. Failed batches keep their atoms in pending_balances and are recorded as failed attempts with no txid; malformed reward addresses are rejected before batching and stay pending with an audit result but no payment row; height 1 is excluded because PhantomX genesis has no spendable contributor UTXO.',
  }),
  '/api/realtime/status': get('Realtime transport status', {description: 'Reports SSE connection state and degraded REST fallback state.'}),

  '/api/admin/login': post('Create an admin session', {requestBody: jsonBody('Login payload', {password: 'string'})}),
  '/api/admin/logout': post('End the admin session', {security: adminSecurity}),
  '/api/admin/session': get('Inspect the current admin session', {security: adminSecurity}),
  '/api/admin/dashboard': get('Admin dashboard aggregates', {security: adminSecurity}),
  '/api/admin/coins': getPost('List configured coins', 'Create or update a configured coin', {post: {security: adminSecurity}}),
  '/api/admin/rpc/test': post('Test a daemon RPC endpoint', {security: adminSecurity, requestBody: jsonBody('RPC test payload', {url: 'string', token: 'string'})}),
  '/api/admin/fees': getPost('Read fee configuration', 'Update fee configuration', {post: {security: adminSecurity}}),
  '/api/admin/settings': getPost('Read admin settings', 'Update admin settings', {post: {security: adminSecurity}}),
  '/api/admin/logs': get('Read admin logs', {security: adminSecurity}),
  '/api/admin/logs/clear': post('Clear admin logs', {security: adminSecurity}),
  '/api/admin/users': getPost('List admin users', 'Create an admin user', {post: {security: adminSecurity}}),
  '/api/admin/monitoring': get('Admin monitoring snapshot', {security: adminSecurity}),
  '/api/admin/payments': get('Admin payment list', {security: adminSecurity}),
  '/api/admin/miners': get('Admin miner list', {security: adminSecurity}),
  '/api/admin/workers': get('Admin worker list', {security: adminSecurity}),
};

module.exports = {
  openapi: '3.0.3',
  info: {
    title: 'PhantomX MiningPool API',
    version: '1.0.0',
    description: [
      'HTTP API for the PhantomX MiningPool dashboard, PoI worker protocol, LibreSpeed-compatible probe, payout status, and admin controls.',
      'Verified pool-observed throughput is authoritative for PoI Power. Declared capacity is configuration only. Authorization and rewards are unchanged.',
      'PoI production requires an active pool session, contribution, verifier certificate, and BFT finalization. Starting PoI is not a contribution; stopping revokes authority.',
    ].join(' '),
  },
  servers: [{url: '/'}],
  tags: [
    {name: 'public', description: 'Public dashboard and pool reads'},
    {name: 'poi', description: 'Proof of Internet worker protocol'},
    {name: 'speedtest', description: 'Pool-observed throughput probe'},
    {name: 'payout', description: 'Payout and reward status'},
    {name: 'realtime', description: 'SSE and connection status'},
    {name: 'admin', description: 'Authenticated admin endpoints'},
  ],
  paths,
  components: {
    securitySchemes: {
      cookieAuth: {type: 'apiKey', in: 'cookie', name: 'session', description: 'Admin session cookie created by /api/admin/login'},
    },
  },
  security: [],
  'x_phantomx': {
    rate_limit: {scope: 'public REST routes; SSE streams use separate connection limits', response: '429'},
    api_keys: {enabled: false, reason: 'No API-key issuance or persistence is implemented.'},
    error_format: {ok: false, error: 'string'},
    payout: {
      interval_minutes: 10,
      batch_rpc: 'sendmany',
      contributor_share_percent: 90,
      verifier_share_percent: 10,
      verifier_share_paid_by_coinbase: true,
      one_transaction_per_cycle: true,
      fee_is_per_batch: true,
      confirmation_fee_tiers: {
        '2': {fee: 0.1, fee_atoms: '10000000'},
        '4': {fee: 0.01, fee_atoms: '1000000'},
        '6': {fee: 0.001, fee_atoms: '100000'},
      },
      default_confirmation_target: 6,
      pending_balances_from_recorded_cycles: true,
      maturity_confirmations: 100,
    },
    ui: {
      separate_coin_pages: false,
      separate_wallet_pages: false,
      block_order: 'height DESC, ts DESC',
      effort_formula: 'elapsed_seconds / target_block_interval_seconds; values above 100% are valid',
    },
    poi: {
      declared_capacity_authoritative: false,
      verified_throughput_authoritative: true,
      measured_values_pool_observed_only: true,
      qt_only_ui_rows: ['PoI Threshold', 'Measured Download', 'Measured Upload', 'Capacity Check'],
      reward_split: {poi_contributors_percent: 90, verifiers_percent: 10, pool_subsidy: false},
      finality: {model: 'poi_attested', role: 'bft_finalization_only', aggregator_certificate_required: true},
      session_lifecycle: {start_is_contribution: false, stop_revokes_authority: true, ws11: true},
    },
    speedtest: {
      compatibility: 'LibreSpeed-style session, garbage, empty, ping, and finish endpoints',
      client_supplied_values_accepted: false,
      private_addresses_rejected_by_default: true,
      proof: 'server-counted bytes plus SHA-256 download receipt chain and pool-issued ping echo',
      session_ttl_ms: 120000,
      max_upload_bytes: 67108864,
      min_measured_bytes: 131072,
    },
  },
};
