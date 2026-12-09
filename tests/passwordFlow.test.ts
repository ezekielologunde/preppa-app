// Pure rules for the password flow (src/lib/passwordFlow.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { CODE_MISMATCH, PASSWORD_NOT_SAVED, passwordNotSavedMessage, passwordSaveReason, passwordTooShort, recoveryErrorMessage } from '../src/lib/passwordFlow';
import { WEB_AUTH_COPY, WEB_PASSWORD_MIN, webAuthError } from '../src/lib/webAuth';

test('passwordTooShort: sign-in never checks the minimum, so an existing 8-9 character password reaches the server', () => {
  for (const pw of ['', 'a', '12345678', '123456789']) {
    assert.equal(passwordTooShort('signin', pw, WEB_PASSWORD_MIN), false, pw);
    assert.equal(passwordTooShort('signin', pw, 8), false, pw);
  }
});

test('passwordTooShort: sign-up and recovery reject a 9-character password on web, accept 10', () => {
  for (const mode of ['signup', 'recovery'] as const) {
    assert.equal(passwordTooShort(mode, '123456789', WEB_PASSWORD_MIN), true, mode);
    assert.equal(passwordTooShort(mode, '1234567890', WEB_PASSWORD_MIN), false, mode);
    assert.equal(passwordTooShort(mode, '1234567', 8), true, `${mode} native`);
    assert.equal(passwordTooShort(mode, '12345678', 8), false, `${mode} native`);
  }
});

const T = 'Couldn\u2019t reach sign-in. Check your connection and try again.';

test('recoveryErrorMessage: a rejected code IS the code-mismatch message, native and web', () => {
  const bad = new Error('Token has expired or is invalid');
  assert.equal(recoveryErrorMessage('verify', bad, { timeoutMessage: T }), CODE_MISMATCH);
  assert.equal(recoveryErrorMessage('verify', bad, { timeoutMessage: T, mapError: webAuthError }), WEB_AUTH_COPY.codeMismatch);
  assert.equal(recoveryErrorMessage('verify', new Error(T), { timeoutMessage: T }), T);
});

test('recoveryErrorMessage: code accepted + password update rejected is NOT the code-mismatch message', () => {
  for (const err of [new Error('weak'), { code: 'weak_password', message: 'Password should be at least 6 characters.' }, { code: 'same_password' }, new Error(T), new Error('Token has expired or is invalid'), {}]) {
    for (const mapError of [undefined, webAuthError]) {
      const msg = recoveryErrorMessage('update', err, { timeoutMessage: T, mapError });
      assert.notEqual(msg, CODE_MISMATCH);
      assert.notEqual(msg, WEB_AUTH_COPY.codeMismatch);
      assert.ok(msg.startsWith(PASSWORD_NOT_SAVED), msg);
    }
  }
});

test('passwordSaveReason: weak, same as old, network, other', () => {
  assert.equal(passwordSaveReason({ code: 'weak_password', message: 'x' }, T), 'weak');
  assert.equal(passwordSaveReason(new Error('Password should contain at least one character of each'), T), 'weak');
  assert.equal(passwordSaveReason({ code: 'same_password' }, T), 'same');
  assert.equal(passwordSaveReason(new Error('New password should be different from the old password.'), T), 'same');
  assert.equal(passwordSaveReason(new Error(T), T), 'network');
  assert.equal(passwordSaveReason(new TypeError('Failed to fetch'), T), 'network');
  assert.equal(passwordSaveReason(new Error('Auth session missing!'), T), 'other');
  assert.equal(passwordSaveReason(null, T), 'other');
  for (const r of ['weak', 'same', 'network', 'other'] as const) assert.ok(passwordNotSavedMessage(r).length > PASSWORD_NOT_SAVED.length + 5);
});
