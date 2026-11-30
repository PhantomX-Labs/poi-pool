'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowRight,
  Boxes,
  CreditCard,
  Cpu,
  Network,
  Server,
  ShieldCheck,
  Terminal,
  Wallet,
} from 'lucide-react';
import { PageHeader, Card, CardHeader, CardTitle, CardContent, Badge } from '@/components/ui';
import { getStatus, getCoins } from '@/lib/api';

export default function GettingStartedPage() {
  const [status, setStatus] = useState<any>(null);
  const [coins, setCoins] = useState<any[]>([]);
  const [apiBase, setApiBase] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [s, c] = await Promise.all([getStatus().catch(() => null), getCoins().catch(() => ({ coins: [] }))]);
        setStatus(s);
        setCoins(c?.coins || s?.public?.coins || []);
      } catch {}
    })();
    if (typeof window !== 'undefined') setApiBase(window.location.origin);
  }, []);

  const poiMode = status ? status.mode === 'proof_of_internet' : true;
  const rpcOk = !!status?.rpc?.ok;
  const rpcError = status?.rpc?.lastError || 'Not Available';
  const height = status?.network?.height;
  const finalizedHeight = status?.network?.finalized_height;
  const finalityStatus = status?.network?.finality_status || 'not_available';
  const sampleCoin = coins.find((c: any) => c.enabled !== false) || coins[0];
  const algorithm = sampleCoin?.algorithm || 'not_available';
  const stratumEndpoint = status?.stratum_endpoint || 'not_available';
  const poolApi = status?.pool_api_url || apiBase || 'this pool HTTP API';

  return (
    <div className="space-y-6 md:space-y-8">
      <PageHeader
        eyebrow="PhantomX Mining Pool"
        title="Getting Started"
        description="Connect the PhantomX Qt wallet to the pool, declare capacity, and earn from verifier-finalized Proof of Internet contributions. All values shown here come from the live pool and node."
        actions={<Link href="/workers" className="px-btn-primary">Monitor Workers <ArrowRight size={16} /></Link>}
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Activity size={18} className="text-px-primary" /> Pool / Node Connection</CardTitle>
          <Badge variant={rpcOk ? 'success' : 'danger'}>{rpcOk ? 'RPC online' : 'RPC offline'}</Badge>
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
          <div>
            <div className="text-xs uppercase tracking-wide text-px-muted">Mode</div>
            <div className="mt-1 font-mono text-px-ink">{status?.mode || 'not_available'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-px-muted">Node height</div>
            <div className="mt-1 font-mono text-px-ink">{height != null ? String(height) : 'N/A'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-px-muted">Finalized height</div>
            <div className="mt-1 font-mono text-px-ink">{finalizedHeight != null ? String(finalizedHeight) : 'N/A'}</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-px-muted">Finality</div>
            <div className="mt-1 font-mono text-px-ink">{finalityStatus}</div>
          </div>
          {!rpcOk ? <div className="col-span-full text-xs text-px-danger">{rpcError}</div> : null}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Terminal size={18} className="text-px-primary" /> {poiMode ? 'Proof of Internet Mining' : 'Stratum Mining'}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {poiMode ? (
              <>
                <div className="rounded-xl border border-px-line bg-px-bg2/70 p-4">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-px-muted">Pool API used by the Qt wallet</div>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm leading-relaxed text-px-ink">{poolApi}</pre>
                  <div className="mt-2 text-xs text-px-muted">Use the MiningPool HTTP API on port 3000. The Stratum port 3333 is not the PoI contribution API.</div>
                </div>

                <div className="space-y-3 text-sm">
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
                    <div className="font-medium text-px-ink">1. Open the PhantomX Qt wallet</div>
                    <p className="mt-1 text-px-muted">Go to the PoI settings page. Set the worker name and reward address, then declare the capacity you actually provide. Use binary units only: B, KiB, MiB, GiB, TiB, PiB, EiB or ZiB.</p>
                  </div>
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
                    <div className="font-medium text-px-ink">2. Register the worker with this pool</div>
                    <p className="mt-1 text-px-muted">The wallet registration sends only the pool domain, worker name, payout address, and informational capacity metadata. No auth token, keystore, or signing key is required.</p>
                    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-px-bg p-3 font-mono text-xs text-px-ink">{`POST ${poolApi}/api/poi/register
{
  "protocol_version": 2,
  "pool_domain": "<pool-domain>",
  "pool_id": "<canonical-pool-id>",
  "worker_id": "<pool-id>/<your-reward-address>.<worker-name>",
  "worker_name": "<worker-name>",
  "address": "<your-reward-address>",
  "role": "poi_worker",
  "capacity_bytes": 104857600,
  "declared_mbps": 100
}`}</pre>
                  </div>
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
                    <div className="font-medium text-px-ink">3. Start contributing</div>
                    <p className="mt-1 text-px-muted">Start the session in the Qt wallet. An active session is not yet a contribution: the pool must accept a PoI share with a real 64-hex evidence hash. Verifiers attest the result and the node finalizes it by BFT before a block is recorded.</p>
                  </div>
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
                    <div className="font-medium text-px-ink">4. Stop and revoke authority</div>
                    <p className="mt-1 text-px-muted">Stopping the session revokes pool authority immediately. WS-11 blocks without a running, authorized pool session are rejected. The informational throughput probe never changes authorization, shares or rewards.</p>
                  </div>
                </div>

                <div className="rounded-xl border border-px-primary/20 bg-px-primary/5 p-4 text-sm text-px-ink/90">
                  <div className="font-medium text-px-ink mb-1">Reward rules</div>
                  <ul className="list-disc space-y-1 pl-5 text-px-muted">
                    <li>90% of each reward goes to PoI contributors and 10% to verifiers. The verifier share is paid by the PhantomX coinbase; the pool batch distributes only the contributor share.</li>
                    <li>There is no pool subsidy and no fixed hashrate estimate.</li>
                    <li>Blocks are accepted only after verifier/BFT finalization; the BFT loop never originates a block.</li>
                    <li>Rewards mature after 100 confirmations. Immature shows the wallet share of finalized pool blocks below that maturity; Paid is the sum of recorded successful sendmany payments. The batch fee can target 2, 4, or 6 confirmations at 0.1, 0.01, or 0.001 coin per batch; this changes priority only, not maturity.</li>
                  </ul>
                </div>
              </>
            ) : (
              <>
                <div className="rounded-xl border border-px-line bg-px-bg2/70 p-4">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-px-muted">Example Stratum Configuration</div>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm leading-relaxed text-px-ink">{`Pool URL: ${stratumEndpoint}
Username: YOUR_WALLET_ADDRESS.worker1
Password: x
Algorithm: ${algorithm} (check selected coin dashboard)`}</pre>
                </div>
                <div className="rounded-xl border border-px-primary/20 bg-px-primary/5 p-4 text-sm text-px-muted">
                  This coin is configured for Stratum mining. PhantomX coins using Proof of Internet should use the Qt wallet flow above instead.
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Monitoring</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {[
              { href: '/', label: 'Overview', desc: 'Network totals and the Miner (PoI) wallet panel', raw: false },
              { href: '/workers', label: 'Workers', desc: 'Declared capacity, accepted contributions, units', raw: false },
              { href: '/blocks', label: 'Blocks', desc: 'Finalized pool-authorized blocks', raw: false },
              { href: '/payments', label: 'Payments', desc: 'Real backend payout records', raw: false },
              { href: '/api/explorer', label: 'API Explorer', desc: 'Rendered live contract: endpoints, parameters, response codes', raw: true },
              { href: '/api/docs?format=json', label: 'API Reference (JSON)', desc: 'Machine-readable OpenAPI contract for clients', raw: true },
            ].map((l) => {
              const className = 'block rounded-xl border border-px-line/70 bg-px-bg2/40 p-3 hover:border-px-primary/30 hover:bg-px-elevated/40 transition-colors';
              const content = (
                <>
                  <div className="font-medium text-px-ink">{l.label}</div>
                  <div className="text-xs text-px-muted">{l.desc}</div>
                </>
              );
              // /api/* is served by the backend, not by the Next.js router.
              // A plain anchor forces a real navigation instead of a client-side 404.
              return l.raw ? (
                <a key={l.href} href={l.href} className={className}>{content}</a>
              ) : (
                <Link key={l.href} href={l.href} className={className}>{content}</Link>
              );
            })}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {[
          { step: '1', title: 'Connect the Pool', icon: <Cpu size={18} />, text: 'Confirm RPC online above and point the Qt wallet at the pool HTTP API port 3000. No separate coin page is needed.' },
          { step: '2', title: 'Declare Capacity', icon: <Server size={18} />, text: 'In the Qt wallet, set a real worker name, reward address and binary-unit capacity.' },
          { step: '3', title: 'Start Contributing', icon: <Network size={18} />, text: 'Start the authorized session. Only accepted PoI shares with verified evidence count as contributions.' },
          { step: '4', title: 'Track Settlement', icon: <ShieldCheck size={18} />, text: 'Watch Workers, Blocks and Payments. Verifier/BFT finalization and 100 confirmations gate the 10-minute sendmany batch.' },
        ].map((s) => (
          <Card key={s.step} className="p-5">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-px-primary/25 bg-px-primary/10 text-px-primary">{s.icon}</div>
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide text-px-primary">Step {s.step}</div>
                <div className="font-display font-semibold text-px-ink">{s.title}</div>
              </div>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-px-muted">{s.text}</p>
          </Card>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {[
          { icon: <Wallet size={16} />, title: 'Miner (PoI) panel', text: 'Enter a reward address on the Overview card to see real workers, shares and units.' },
          { icon: <Boxes size={16} />, title: 'Blocks page', text: 'Shows finalized pool-authorized blocks with reward split and finality status.' },
          { icon: <CreditCard size={16} />, title: 'Payments page', text: 'Shows only payouts actually recorded by the backend payout engine.' },
        ].map((x) => (
          <Card key={x.title} className="p-4">
            <div className="flex items-center gap-2 text-sm font-medium text-px-ink">{x.icon}{x.title}</div>
            <p className="mt-2 text-xs text-px-muted">{x.text}</p>
          </Card>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <Badge variant="primary">PhantomX Ecosystem</Badge>
        <Badge variant="info">Proof of Internet</Badge>
        <Badge variant="success">BFT Finality</Badge>
        <Badge variant="warning">Binary Capacity Units</Badge>
      </div>
    </div>
  );
}
