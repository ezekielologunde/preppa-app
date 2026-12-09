import React, { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { sendEmailOtp, verifyEmailOtp, sendPasswordResetOtp, updatePassword, AUTH_TIMEOUT_MESSAGE } from '../../lib/supabase';
import { passwordSaveReason, passwordNotSavedMessage, recoveryErrorMessage, type PasswordSaveReason } from '../../lib/passwordFlow';
import { Btn } from '../../ui/primitives';
import { Icon } from '../../ui/Icon';
import { useC } from '../../theme/ThemeContext';
import { type, radius, FILL } from '../../theme/theme';
import { Spinner, Title, Lead, useShake } from './authUi';

// Optional props default to the native behaviour: a 24 second resend cooldown and today's copy.
export function Code({ email, onNext, onSignOut, newPassword, resendCooldownSec = 24, mapError }: {
  email: string;
  onNext: () => void;
  /** The store's logout(): clears the signed-in state, removes this device's push token and the
   *  session. Required so the recovery "Sign out" never bypasses it. */
  onSignOut: () => void;
  newPassword?: string;
  resendCooldownSec?: number;
  mapError?: (err: unknown, ctx?: 'auth' | 'code') => string;
}) {
  const c = useC();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [cool, setCool] = useState(0);
  const [resent, setResent] = useState(false);
  const [resending, setResending] = useState(false);
  // Recovery only: the code was accepted (the user is signed in) but the new password was not saved.
  const [saveFailed, setSaveFailed] = useState<PasswordSaveReason | null>(null);
  const [retryPassword, setRetryPassword] = useState(newPassword ?? '');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const ref = useRef<TextInput>(null);
  const shake = useShake();
  useEffect(() => { const t = setTimeout(() => ref.current?.focus(), 300); return () => clearTimeout(t); }, []);
  useEffect(() => { if (cool <= 0) return; const t = setTimeout(() => setCool((v) => v - 1), 1000); return () => clearTimeout(t); }, [cool]);
  useEffect(() => {
    // NB: depend on `code` only. If `busy` were a dep, flipping it in setBusy(true)
    // would re-run this effect and cancel the in-flight verify before it resolves.
    if (code.length !== 6 || busy) return;
    setBusy(true);
    let cancelled = false;
    verifyEmailOtp(email, code).then(
      async () => {
        if (newPassword) {
          try {
            await updatePassword(newPassword);
          } catch (e) {
            // The code was good and the session is live: say so, keep the user here to retry or sign out.
            if (cancelled) return;
            setBusy(false);
            setSaveFailed(passwordSaveReason(e, AUTH_TIMEOUT_MESSAGE));
            shake.fire();
            return;
          }
        }
        if (!cancelled) onNext();
      },
      (e: unknown) => {
        if (cancelled) return;
        setBusy(false);
        // A stalled network surfaces the timeout message; anything else is a bad code.
        setErr(recoveryErrorMessage('verify', e, { timeoutMessage: AUTH_TIMEOUT_MESSAGE, mapError }));
        shake.fire();
        setCode('');
      },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);
  const resend = async () => {
    if (resending || cool > 0) return;
    setResending(true);
    setErr(null);
    try {
      await (newPassword ? sendPasswordResetOtp(email) : sendEmailOtp(email));
      setCool(resendCooldownSec);
      setResent(true);
      setTimeout(() => setResent(false), 2400);
    } catch (e: any) {
      setErr(mapError ? mapError(e, 'code') : e?.message === AUTH_TIMEOUT_MESSAGE ? e.message : 'Couldn’t resend the code. Check your connection and try again.');
    } finally {
      setResending(false);
    }
  };
  // Save the new password again on the live session: no new code needed.
  const retrySave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await updatePassword(retryPassword);
      setSaving(false);
      setSaveFailed(null);
      onNext();
    } catch (e) {
      setSaving(false);
      setSaveFailed(passwordSaveReason(e, AUTH_TIMEOUT_MESSAGE));
      shake.fire();
    }
  };
  // Leave without a password change: end the session the accepted code opened.
  const signOut = () => {
    if (saving) return;
    onSignOut();
    setSaveFailed(null);
    setCode('');
    setNotice('You are signed out and your password was not changed. Resend a code to try again.');
  };
  if (saveFailed) {
    return (
      <>
        <Title parts={['You are signed in.']} />
        <Lead>Set your password now, or sign out.</Lead>
        <Animated.View style={{ marginTop: 22, transform: [{ translateX: shake.x }] }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, marginBottom: 14 }}><Icon name="info" size={15} color={c.red} /><Text style={[type(13, 700), { color: c.red, flex: 1 }]}>{passwordNotSavedMessage(saveFailed)}</Text></View>
          <Text style={[type(12.5, 800), { color: c.soft, marginBottom: 8 }]}>New password</Text>
          <TextInput value={retryPassword} onChangeText={setRetryPassword} onSubmitEditing={retrySave} secureTextEntry autoCapitalize="none" autoComplete="password-new" textContentType="newPassword" placeholderTextColor={c.muted} accessibilityLabel="New password" style={[stt.input, { backgroundColor: c.surface, borderColor: c.red, color: c.ink }]} />
        </Animated.View>
        <View style={{ flex: 1, minHeight: 24 }} />
        <Btn label={saving ? 'Saving…' : 'Save new password'} loading={saving} onPress={retrySave} block lg />
        <Pressable onPress={signOut} disabled={saving} accessibilityRole="button" style={{ marginTop: 16, alignSelf: 'center' }}>
          <Text style={[type(13.5, 700), { color: c.soft }]}>Sign out</Text>
        </Pressable>
      </>
    );
  }
  return (
    <>
      <Title parts={['Check your inbox.']} />
      <Lead>We sent a 6-digit code to <Text style={{ color: c.ink, fontFamily: type(15.5, 700).fontFamily }}>{email}</Text>.</Lead>
      <Animated.View style={{ flexDirection: 'row', gap: 9, marginTop: 22, transform: [{ translateX: shake.x }] }}>
        {Array.from({ length: 6 }).map((_, i) => {
          const live = i === code.length && !busy;
          return (
            <View key={i} style={[stt.otpBox, { backgroundColor: c.surface, borderColor: err ? c.red : live ? c.primary : c.border }]}>
              <Text style={[type(23, 900), { color: c.ink }]}>{code[i] || ''}</Text>
            </View>
          );
        })}
        <TextInput
          ref={ref}
          value={code}
          onChangeText={(t) => { setCode(t.replace(/\D/g, '').slice(0, 6)); if (err) setErr(null); if (notice) setNotice(null); }}
          keyboardType="number-pad"
          maxLength={6}
          autoFocus
          accessibilityLabel="Six digit verification code"
          caretHidden
          selectionColor="transparent"
          style={[FILL, { color: 'transparent', fontSize: 24, textAlign: 'center' }] as any}
        />
      </Animated.View>
      {err ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 12 }}><Icon name="info" size={15} color={c.red} /><Text style={[type(13, 700), { color: c.red }]}>{err}</Text></View> : null}
      {notice ? <Text style={[type(13, 700), { color: c.soft, marginTop: 12 }]}>{notice}</Text> : null}
      {busy ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12 }}><Spinner size={15} color={c.primaryD} track={c.border} /><Text style={[type(13, 700), { color: c.soft }]}>Verifying…</Text></View> : null}
      <View style={{ flex: 1, minHeight: 24 }} />
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingBottom: 4 }}>
        <Text style={[type(14, 600), { color: c.muted }]}>{resent ? 'Code re-sent ✓' : resending ? 'Sending another code…' : 'Didn’t get it?'}</Text>
      {!resent && !resending ? <Pressable disabled={cool > 0} onPress={resend} accessibilityRole="button" accessibilityState={{ disabled: cool > 0 }}><Text style={[type(14, 800), { color: cool > 0 ? c.muted : c.primary, textDecorationLine: cool > 0 ? 'none' : 'underline' }]}>{cool > 0 ? `Resend in ${cool}s` : 'Resend code'}</Text></Pressable> : null}
      </View>
    </>
  );
}

const stt = StyleSheet.create({
  input: { height: 56, borderRadius: radius.card, paddingHorizontal: 18, borderWidth: 1, fontSize: 16 },
  otpBox: { flex: 1, height: 60, borderRadius: radius.card, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
});
