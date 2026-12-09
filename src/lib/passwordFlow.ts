// Password rules and outcomes for the shared sign-in forms (AuthForm, CodeForm).
//
// Pure: no React, no React Native. The forms read these; tests/passwordFlow.test.ts pins them.

/** Which form the password field belongs to. 'recovery' is the new password chosen on "Forgot password?". */
export type PasswordMode = 'signin' | 'signup' | 'recovery';

/**
 * Whether the client minimum stops this submit before any request. Only a password being created
 * (a new account, or a new password during recovery) is checked: an existing password at sign-in
 * always goes to the server, which stays the authority, so an older shorter password still works.
 */
export function passwordTooShort(mode: PasswordMode, password: string, min: number): boolean {
  if (mode === 'signin') return false;
  return password.length < min;
}

// ---------------------------------------------------------------------------------------------
// Recovery: the code verifies first (that signs the user in), then the new password is saved.

/** Native copy for a rejected code. */
export const CODE_MISMATCH = 'That code didn\u2019t match. Check the digits and try again.';

/** Why a new password was not saved after the code was accepted. */
export type PasswordSaveReason = 'weak' | 'same' | 'network' | 'other';

export const PASSWORD_NOT_SAVED = 'Code accepted, but your new password could not be saved.';

const SAVE_REASON_COPY: Readonly<Record<PasswordSaveReason, string>> = Object.freeze({
  weak: 'That password is too weak. Choose a stronger one.',
  same: 'It is the same as your current password. Choose a different one.',
  network: 'Check your connection and try again.',
  other: 'Try again, or sign out and start over.',
});

function ownString(obj: unknown, key: string): string | null {
  if (obj === null || typeof obj !== 'object') return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
    const v = (obj as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

const WEAK = /weak[ _]password|password should (be|contain)|too weak/i;
const SAME = /same[ _]password|should be different/i;
const NETWORK = /failed to fetch|network|fetch failed|^Couldn.t reach sign-in/i;

/** The reason class of an updatePassword failure. Reads only the error's own code and message. */
export function passwordSaveReason(err: unknown, timeoutMessage: string): PasswordSaveReason {
  const parts = [ownString(err, 'code'), ownString(err, 'message'), typeof err === 'string' ? err : null].filter((v): v is string => v !== null);
  if (parts.some((p) => SAME.test(p))) return 'same';
  if (parts.some((p) => WEAK.test(p))) return 'weak';
  if (parts.some((p) => p === timeoutMessage || NETWORK.test(p))) return 'network';
  return 'other';
}

export function passwordNotSavedMessage(reason: PasswordSaveReason): string {
  return `${PASSWORD_NOT_SAVED} ${SAVE_REASON_COPY[reason] ?? SAVE_REASON_COPY.other}`;
}

/**
 * The message for a failed recovery step. 'verify': the code was rejected (or the request timed
 * out), the user is not signed in, and the mismatch copy (or mapError's) applies. 'update': the
 * code was accepted and the user IS signed in; only the password save failed, so the message says
 * so on native and web alike and never blames the code.
 */
export function recoveryErrorMessage(
  stage: 'verify' | 'update',
  err: unknown,
  opts: { timeoutMessage: string; mapError?: (err: unknown, ctx?: 'auth' | 'code') => string },
): string {
  if (stage === 'update') return passwordNotSavedMessage(passwordSaveReason(err, opts.timeoutMessage));
  if (opts.mapError) return opts.mapError(err, 'code');
  return ownString(err, 'message') === opts.timeoutMessage ? opts.timeoutMessage : CODE_MISMATCH;
}
