// Pure rules for the password flow (src/lib/passwordFlow.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { passwordTooShort } from '../src/lib/passwordFlow';
import { WEB_PASSWORD_MIN } from '../src/lib/webAuth';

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
