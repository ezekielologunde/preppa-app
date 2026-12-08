import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, ScrollView, ActivityIndicator, Platform } from 'react-native';
import { useRouter } from 'expo-router';
import { useC } from '../../src/theme/ThemeContext';
import { type, radius } from '../../src/theme/theme';
import { useStore } from '../../src/store/store';
import { Icon, Btn, Press } from '../../src/ui';
import { Screen, TopBar, Dock } from '../../src/ui/layout';
import { COOK_AGREEMENT, COOK_AGREEMENT_VERSION } from '../../src/lib/cookAgreement';
import { acceptCookAgreement, fetchCookAgreementStatus, AcceptAgreementError } from '../../src/lib/cookAgreementGate';
import {
  ACCEPT_FAILURE_MESSAGES,
  AGREEMENT_WHAT_CHANGED,
  agreementScreenMode,
  versionToAccept,
  type AgreementStatus,
} from '../../src/lib/cookAgreementGateLogic';

const TITLE = 'Cook Agreement';

export default function CookAgreementScreen() {
  const c = useC();
  const router = useRouter();
  const { toast } = useStore();
  const [status, setStatus] = useState<AgreementStatus | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    setStatus(null);
    setStatus(await fetchCookAgreementStatus());
  }, []);
  useEffect(() => { void load(); }, [load]);

  const mode = agreementScreenMode(status);
  const version = versionToAccept({ status, checked, busy, appVersion: COOK_AGREEMENT_VERSION });

  const accept = async () => {
    if (inFlight.current || !version) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await acceptCookAgreement(version);
      toast('Thanks. You’ve accepted the Cook Agreement.', 'check', true);
      if (router.canGoBack()) router.back();
      else router.replace('/my-hub');
    } catch (e) {
      const failure = e instanceof AcceptAgreementError ? e.failure : 'failed';
      toast(ACCEPT_FAILURE_MESSAGES[failure], 'info');
      // The server moved on to a newer version: re-check so the screen asks for a reload.
      if (failure === 'outdated') { setChecked(false); void load(); }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const message = (title: string, body: string, action?: React.ReactNode, alert?: boolean) => (
    <Screen>
      <TopBar title={TITLE} />
      <View accessibilityRole={alert ? 'alert' : undefined} style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <Text accessibilityRole="header" style={[type(16, 900), { color: c.ink, textAlign: 'center' }]}>{title}</Text>
        <Text style={[type(13.5, 600), { color: c.soft, textAlign: 'center', lineHeight: 20, marginTop: 6, marginBottom: action ? 16 : 0, maxWidth: 360 }]}>{body}</Text>
        {action}
      </View>
    </Screen>
  );

  if (mode === 'loading') {
    return (
      <Screen>
        <TopBar title={TITLE} />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color={c.primary} accessibilityLabel="Loading the Cook Agreement" />
        </View>
      </Screen>
    );
  }
  if (mode === 'error' && status?.kind === 'error') {
    return message('Couldn’t load the Cook Agreement', status.message, <Btn label="Try again" icon="repeat" onPress={load} />, true);
  }
  if (mode === 'unavailable') {
    return message('Nothing to accept', 'There is nothing for you to accept right now.');
  }
  if (mode === 'noKitchen') {
    return message('No kitchen yet', 'You need a kitchen before you can accept the Cook Agreement.');
  }
  if (mode === 'reload') {
    const web = Platform.OS === 'web';
    return message(
      'A newer Cook Agreement is out',
      web
        ? 'This page has an older copy of the agreement. Reload to read the current version before you accept.'
        : 'This version of Preppa has an older copy of the agreement. Close and reopen Preppa, or update it from the app store, to read the current version before you accept.',
      web
        ? <Btn label="Reload" icon="repeat" onPress={() => { if (typeof window !== 'undefined') window.location.reload(); }} />
        : <Btn label="Check again" icon="repeat" onPress={load} />,
    );
  }

  const review = mode === 'review';
  return (
    <Screen>
      <TopBar title={TITLE} sub={review ? 'Accept it to keep taking new orders' : 'You’ve accepted the current version'} />
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: 16, paddingBottom: review ? 120 : 40, gap: 14 }}>
        {review ? (
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 14, borderRadius: radius.md, backgroundColor: c.primaryL, borderWidth: 1, borderColor: c.primary }}>
            <Icon name="info" size={18} color={c.primaryD} />
            <Text style={[type(13, 700), { color: c.primaryD, flex: 1, lineHeight: 19 }]}>{AGREEMENT_WHAT_CHANGED}</Text>
          </View>
        ) : (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, borderRadius: radius.md, backgroundColor: c.greenL }}>
            <Icon name="check" size={18} color={c.green} />
            <Text style={[type(13, 700), { color: c.green, flex: 1 }]}>You’ve accepted the current Cook Agreement.</Text>
          </View>
        )}

        {review || (status?.kind === 'accepted' && status.appHasCurrentText) ? (
          <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: radius.md, backgroundColor: c.bg2, padding: 14 }}>
            <Text style={[type(12.5, 500), { color: c.soft, lineHeight: 19 }]}>{COOK_AGREEMENT}</Text>
          </View>
        ) : null}

        {review ? (
          <Press scale={0.99} onPress={() => setChecked((v) => !v)} role="checkbox" checked={checked} disabled={busy} label="I’ve read the Cook Agreement and I agree to it.">
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 14, borderRadius: radius.md, borderWidth: 1.5, borderColor: checked ? c.primary : c.border, backgroundColor: checked ? c.primaryL : c.surface }}>
              <View style={{ width: 24, height: 24, borderRadius: 8, borderWidth: 2, borderColor: checked ? c.primary : c.border, backgroundColor: checked ? c.primary : 'transparent', alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
                {checked ? <Icon name="check" size={14} color="#fff" /> : null}
              </View>
              <Text style={[type(14, 700), { color: c.ink, flex: 1, lineHeight: 20 }]}>I’ve read the Cook Agreement and I agree to it.</Text>
            </View>
          </Press>
        ) : null}
      </ScrollView>

      {review ? (
        <Dock>
          <Btn label={busy ? 'Accepting…' : 'Accept'} flex={1} loading={busy} disabled={!version} onPress={accept} />
        </Dock>
      ) : null}
    </Screen>
  );
}
