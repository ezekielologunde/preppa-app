import React, { useCallback, useRef, useState } from 'react';
import { View, Text } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { useC } from '../theme/ThemeContext';
import { type, radius } from '../theme/theme';
import { Icon, Press } from '../ui';
import { fetchCookAgreementStatus } from '../lib/cookAgreementGate';
import { AGREEMENT_BANNER_TEXT, showAgreementBanner, type AgreementStatus } from '../lib/cookAgreementGateLogic';

/**
 * My Hub banner: shown only when the cook has a kitchen and has not accepted the current
 * Cook Agreement. While loading, on error, or before the database change ships, it renders nothing.
 * Re-checks on focus, so it disappears after the cook accepts and comes back.
 */
export function CookAgreementBanner() {
  const c = useC();
  const router = useRouter();
  const [status, setStatus] = useState<AgreementStatus | null>(null);
  const latest = useRef(0);

  useFocusEffect(useCallback(() => {
    const call = ++latest.current;
    void fetchCookAgreementStatus().then((s) => { if (call === latest.current) setStatus(s); });
    return () => { latest.current++; };
  }, []));

  if (!showAgreementBanner(status)) return null;

  return (
    <Press
      scale={0.98}
      onPress={() => router.push('/hub/agreement')}
      label={`${AGREEMENT_BANNER_TEXT} Review and accept.`}
      style={{ marginHorizontal: 20, marginTop: 18 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: radius.md, backgroundColor: c.redL, borderWidth: 1, borderColor: c.red }}>
        <Icon name="info" size={20} color={c.red} />
        <View style={{ flex: 1 }}>
          <Text style={[type(13.5, 800), { color: c.ink, lineHeight: 19 }]}>{AGREEMENT_BANNER_TEXT}</Text>
          <Text style={[type(12.5, 800), { color: c.red, marginTop: 4 }]}>Review and accept</Text>
        </View>
        <Icon name="chevRight" size={16} color={c.red} />
      </View>
    </Press>
  );
}
