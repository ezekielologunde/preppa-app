// Web "Forgot password" in the sign-in sheet: the recovery code signs the user in BEFORE the new
// password is saved. If the save then fails, the sheet must stay on "Code accepted, but your new
// password could not be saved" instead of finishing on the sign-in alone and closing as a success.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { FIRST_STEP, nextStep, recoveryInProgress, shouldFinishOnSignedIn, type SheetEvent, type SheetStep } from '../src/lib/authSheetLogic';

/** The host's view of one open request: the sheet's step and whether the store reports a sign-in. */
function host(start: SheetStep = FIRST_STEP) {
  let step = start;
  let signedIn = false;
  let finished = 0;
  const decide = () => {
    if (shouldFinishOnSignedIn({ open: true, signedIn, signedInAtOpen: false, recoveryInProgress: recoveryInProgress(step) })) finished++;
  };
  return {
    event(e: SheetEvent) { step = nextStep(step, e); },
    /** The store's reconcile saw the session (SIGNED_IN): the host's signedIn effect runs. */
    storeSignedIn() { signedIn = true; decide(); },
    /** CodeForm's success callback (onCodeNext): step goes on and onFormSignedIn calls finish(). */
    codeSucceeded() { step = nextStep(step, 'verified'); finished++; },
    get step() { return step; },
    get finished() { return finished; },
  };
}

test('a recovery whose password save fails does not finish on the sign-in the code opened', () => {
  const h = host();
  h.event('recoverySent');
  assert.equal(h.step, 'recover');
  h.storeSignedIn(); // code accepted, updatePassword then fails: CodeForm shows the save-failed screen
  assert.equal(h.finished, 0, 'the sheet must stay on the save-failed screen');
  assert.equal(h.step, 'recover');
});

test('the recovery finishes through the code form once the password is saved', () => {
  const h = host();
  h.event('recoverySent');
  h.storeSignedIn();
  h.codeSucceeded(); // updatePassword (or the retry) succeeded
  assert.equal(h.step, 'success');
  assert.equal(h.finished, 1);
  // A later signedIn re-evaluation after recovery is over may finish too; the host's finishing guard
  // makes that a no-op. The decision itself no longer blocks:
  assert.equal(shouldFinishOnSignedIn({ open: true, signedIn: true, signedInAtOpen: false, recoveryInProgress: recoveryInProgress(h.step) }), true);
});

test('a normal sign-in still finishes on the store sign-in', () => {
  for (const [events, label] of [[[], 'password form'], [['codeSent'], 'email code'], [['create'], 'create account']] as const) {
    const h = host();
    for (const e of events) h.event(e as SheetEvent);
    h.storeSignedIn();
    assert.equal(h.finished, 1, label);
  }
});

test('shouldFinishOnSignedIn: the other guards are unchanged', () => {
  const base = { open: true, signedIn: true, signedInAtOpen: false, recoveryInProgress: false };
  assert.equal(shouldFinishOnSignedIn(base), true);
  assert.equal(shouldFinishOnSignedIn({ ...base, open: false }), false, 'no open request');
  assert.equal(shouldFinishOnSignedIn({ ...base, signedIn: false }), false, 'not signed in');
  assert.equal(shouldFinishOnSignedIn({ ...base, signedInAtOpen: true }), false, 'was already signed in when the sheet opened');
  assert.equal(shouldFinishOnSignedIn({ ...base, recoveryInProgress: true }), false, 'recovery in progress');
});

test('only the recovery code step counts as a recovery in progress', () => {
  const steps: SheetStep[] = ['email', 'code', 'password', 'create', 'recover', 'success'];
  assert.deepEqual(steps.filter(recoveryInProgress), ['recover']);
});

test('wiring (secondary): the host decides through shouldFinishOnSignedIn with the step AuthSheet reports', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');
  const hostSrc = read('src/components/auth/AuthSheetHost.tsx');
  assert.match(hostSrc, /if \(shouldFinishOnSignedIn\(\{ open: sheet\.open, signedIn, signedInAtOpen: signedInAtOpen\.current, recoveryInProgress: recovering\.current \}\)\) finish\(\);/);
  assert.match(hostSrc, /onRecoveryChange=\{onRecoveryChange\}/);
  assert.match(hostSrc, /recovering\.current = inProgress;/);
  const sheetSrc = read('src/components/auth/AuthSheet.tsx');
  assert.match(sheetSrc, /useEffect\(\(\) => \{ onRecoveryChange\(recoveryInProgress\(step\)\); \}, \[step, onRecoveryChange\]\);/);
});
