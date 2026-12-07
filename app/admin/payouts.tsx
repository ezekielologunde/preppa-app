import React, { useRef, useState } from 'react';
import { View, Text, ScrollView, TextInput } from 'react-native';
import { useRouter } from 'expo-router';
import { useC } from '../../src/theme/ThemeContext';
import { type, radius } from '../../src/theme/theme';
import { Screen, Block, Empty, Btn, Press, Icon } from '../../src/ui';
import { useStore } from '../../src/store/store';
import { useAdminPayouts } from '../../src/data/hooks';
import * as admin from '../../src/lib/admin';
import { AdminHeader } from '../../src/components/admin/AdminHeader';
import { ErrorRetry } from '../../src/components/admin/states';
import { money } from '../../src/data/data';
import { confirmAction } from '../../src/lib/confirm';

const FILTERS: { label: string; value: admin.AdminPayoutStatus | undefined }[] = [
  { label: 'Needs review', value: 'needs_review' },
  { label: 'Pending', value: 'pending' },
  { label: 'Paid', value: 'paid' },
  { label: 'Failed', value: 'failed' },
  { label: 'All', value: undefined },
];

function when(iso: string): string { try { return new Date(iso).toLocaleString(); } catch { return ''; } }

function StatusPill({ status }: { status: admin.AdminPayoutStatus }) {
  const c = useC();
  const map: Record<admin.AdminPayoutStatus, { label: string; fg: string; bg: string }> = {
    paid: { label: 'Paid', fg: c.green, bg: c.greenL },
    pending: { label: 'Pending', fg: c.primary, bg: c.primaryL },
    needs_review: { label: 'Needs review', fg: c.red, bg: c.redL },
    failed: { label: 'Failed', fg: c.red, bg: c.redL },
  };
  const s = map[status];
  return (
    <View style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: s.bg }}>
      <Text style={[type(11.5, 800), { color: s.fg }]}>{s.label}</Text>
    </View>
  );
}

function ResolveRow({ payout, onChanged }: { payout: admin.AdminPayout; onChanged: () => void }) {
  const c = useC();
  const { toast } = useStore();
  const [transferId, setTransferId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const resolutionInFlight = useRef(false);

  const resolve = async (outcome: 'paid' | 'failed') => {
    if (resolutionInFlight.current) return;
    if (outcome === 'paid' && !/^tr_[A-Za-z0-9]+$/.test(transferId.trim())) {
      toast('Enter a valid Stripe transfer id beginning with tr_', 'info');
      return;
    }
    if (outcome === 'failed' && note.trim().length < 4) {
      toast('Add a note explaining why no transfer should be marked paid', 'info');
      return;
    }
    resolutionInFlight.current = true;
    setBusy(true);
    try {
      await admin.resolvePayout(payout.id, outcome, transferId.trim() || undefined, note.trim() || undefined);
      toast(outcome === 'paid' ? 'Marked paid' : 'Marked failed', 'check', true);
      onChanged();
    } catch {
      toast('Could not update this payout. Refresh it and check Stripe before trying again.', 'info');
    } finally { resolutionInFlight.current = false; setBusy(false); }
  };
  const requestResolve = (outcome: 'paid' | 'failed') => {
    const transfer = transferId.trim();
    const reason = note.trim();
    if (outcome === 'paid' && !/^tr_[A-Za-z0-9]+$/.test(transfer)) {
      toast('Enter a valid Stripe transfer id beginning with tr_', 'info');
      return;
    }
    if (outcome === 'failed' && reason.length < 4) {
      toast('Add a note explaining why no transfer should be marked paid', 'info');
      return;
    }
    const kitchen = payout.kitchen_name ?? 'this kitchen';
    confirmAction(
      outcome === 'paid' ? 'Confirm payout as paid?' : 'Confirm payout as failed?',
      outcome === 'paid'
        ? `Record ${money(payout.amount_cents / 100)} for ${kitchen} as paid using Stripe transfer ${transfer}.`
        : `Record ${money(payout.amount_cents / 100)} for ${kitchen} as failed. Reconciliation note: ${reason}`,
      () => void resolve(outcome),
      outcome === 'paid' ? 'Mark paid' : 'Mark failed',
    );
  };

  return (
    <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: c.border2, paddingTop: 12, gap: 10 }}>
      <Text style={[type(12, 600), { color: c.soft }]}>
        Search the Stripe dashboard for idempotency key <Text style={[type(12, 800), { color: c.ink }]}>{`payout_${payout.id}`}</Text> to find the real transfer (or confirm none exists).
      </Text>
      <TextInput
        value={transferId}
        onChangeText={setTransferId}
        placeholder="tr_… (required to mark paid)"
        placeholderTextColor={c.muted}
        accessibilityLabel="Stripe transfer ID required to mark paid"
        autoCapitalize="none"
        autoCorrect={false}
        style={{ height: 42, borderWidth: 1, borderColor: c.border, borderRadius: radius.md, paddingHorizontal: 12, color: c.ink, backgroundColor: c.bg2, ...(type(13.5, 600) as object) }}
      />
      <TextInput
        value={note}
        onChangeText={setNote}
        placeholder="Reconciliation note (required when marking failed)"
        placeholderTextColor={c.muted}
        accessibilityLabel="Reconciliation note required when marking failed"
        maxLength={1000}
        style={{ height: 42, borderWidth: 1, borderColor: c.border, borderRadius: radius.md, paddingHorizontal: 12, color: c.ink, backgroundColor: c.bg2, ...(type(13.5, 600) as object) }}
      />
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Btn label="Mark paid" icon="check" loading={busy} disabled={busy} onPress={() => requestResolve('paid')} height={40} />
        <Btn label="Mark failed" variant="ghost" loading={busy} disabled={busy || note.trim().length < 4} onPress={() => requestResolve('failed')} height={40} />
      </View>
    </View>
  );
}

export default function AdminPayouts() {
  const c = useC();
  const router = useRouter();
  const [filter, setFilter] = useState<admin.AdminPayoutStatus | undefined>('needs_review');
  const [nonce, setNonce] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const { data, loading, error } = useAdminPayouts(filter, nonce);
  const refetch = () => setNonce((n) => n + 1);

  return (
    <Screen max={900}>
      <AdminHeader title="Payouts" sub={loading ? 'Loading…' : `${data?.length ?? 0} payout${data?.length === 1 ? '' : 's'}`} back={() => router.push('/admin')} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        {FILTERS.map((f) => {
          const on = f.value === filter;
          return (
            <Press key={f.label} scale={0.96} onPress={() => setFilter(f.value)} label={`${f.label} payout filter${on ? ', selected' : ''}`} selected={on}>
              <View style={{ paddingHorizontal: 13, minHeight: 44, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? c.primaryD : c.bg2, borderWidth: 1, borderColor: on ? c.primaryD : c.border }}>
                <Text style={[type(12.5, 800), { color: on ? '#fff' : c.ink }]}>{f.label}</Text>
              </View>
            </Press>
          );
        })}
      </View>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 80 }}>
        {loading ? (
          <Block><Text style={[type(14, 600), { color: c.soft }]}>Loading…</Text></Block>
        ) : error ? (
          <ErrorRetry message="Check your connection and try loading payouts again." onRetry={refetch} />
        ) : !data || data.length === 0 ? (
          <Empty icon="bank" title="No payouts here" body="Nothing matches this filter right now." />
        ) : (
          data.map((p) => {
            const open = openId === p.id;
            return (
              <Block key={p.id}>
                <Press scale={0.995} onPress={() => setOpenId(open ? null : p.id)} label={`${open ? 'Hide' : 'Show'} payout details for ${p.kitchen_name ?? 'unknown kitchen'}`} expanded={open}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                    <View style={{ flex: 1 }}>
                      <Text style={[type(16, 900), { color: c.ink, letterSpacing: -0.3 }]}>{money(p.amount_cents / 100)}</Text>
                      <Text style={[type(12.5, 600), { color: c.soft, marginTop: 2 }]}>
                        {p.kitchen_name ?? 'Unknown kitchen'} · {p.source === 'auto' ? 'Automatic' : 'Manual'}
                      </Text>
                      <Text style={[type(12, 600), { color: c.muted, marginTop: 4 }]}>
                        {when(p.created_at)}{p.failure_reason ? ` · ${p.failure_reason}` : ''}{p.reconcile_attempts > 0 ? ` · ${p.reconcile_attempts} attempts` : ''}
                      </Text>
                    </View>
                    <StatusPill status={p.status} />
                    <Icon name={open ? 'chevDown' : 'chevRight'} size={18} color={c.muted} />
                  </View>
                </Press>
                {open && p.status === 'needs_review' ? <ResolveRow payout={p} onChanged={() => { setOpenId(null); refetch(); }} /> : null}
              </Block>
            );
          })
        )}
      </ScrollView>
    </Screen>
  );
}
