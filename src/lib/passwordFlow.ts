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
