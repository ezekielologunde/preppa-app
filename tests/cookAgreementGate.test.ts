// Cook Agreement re-acceptance decisions (preppa-agreement-reaccept-design.md, "What the cook sees").
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { COOK_AGREEMENT, COOK_AGREEMENT_VERSION } from '../src/lib/cookAgreement';
import {
  AGREEMENT_BANNER_TEXT,
  agreementScreenMode,
  classifyAcceptError,
  decideAgreementStatus,
  isCookAgreementRequired,
  isMissingRpc,
  planPublishPreflight,
  planSubmitErrorAction,
  quoteSubmitErrorAction,
  showAgreementBanner,
  versionToAccept,
  PLAN_NOT_PUBLISHED_AGREEMENT,
  PLAN_PUBLISHED_NOT_LINKED_AGREEMENT,
  QUOTE_AGREEMENT_REQUIRED,
  type AgreementStatus,
} from '../src/lib/cookAgreementGateLogic';

const APP = '2026-12-draft-3';
const KID = '11111111-1111-1111-1111-111111111111';
const row = (over: Partial<{ kitchen_id: string; current_version: string; accepted: boolean }> = {}) =>
  ({ kitchen_id: KID, current_version: APP, accepted: false, ...over });

// Shared contract with the database half: same version, same text hash.
test('the app agreement matches the contract version and sha256', () => {
  assert.equal(COOK_AGREEMENT_VERSION, '2026-12-draft-3');
  assert.equal(
    createHash('sha256').update(COOK_AGREEMENT, 'utf8').digest('hex'),
    'f22b27e7c0f4881ca9d500cc08e320b6e790f9bb7b1393f3264645e2061f68ef',
  );
});

test('banner copy is the agreed sentence, true before and after listings are hidden', () => {
  assert.equal(AGREEMENT_BANNER_TEXT, 'The Cook Agreement changed. Accept it to keep taking new orders.');
  assert.doesNotMatch(AGREEMENT_BANNER_TEXT, /hidden/);
});

// --- the app ships before the database change -------------------------------------------------

test('a status RPC that does not exist yet is unavailable: no banner, no error', () => {
  const missing = [
    { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.my_cook_agreement_status without parameters in the schema cache' }, status: 404 },
    { data: null, error: { code: '42883', message: 'function public.my_cook_agreement_status() does not exist' }, status: 404 },
    { data: null, error: { code: '', message: 'Not Found' }, status: 404 },
    // Detected by code alone, whatever the HTTP status.
    { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: null },
  ];
  for (const res of missing) {
    const s = decideAgreementStatus(res, APP);
    assert.deepEqual(s, { kind: 'unavailable' });
    assert.equal(showAgreementBanner(s), false);
    assert.equal(agreementScreenMode(s), 'unavailable');
  }
});

test('other RPC failures are errors, and still show no banner', () => {
  for (const res of [
    { data: null, error: { code: '', message: 'TypeError: Failed to fetch' }, status: 0 },
    { data: null, error: { code: '42501', message: 'permission denied for function my_cook_agreement_status' }, status: 403 },
  ]) {
    const s = decideAgreementStatus(res, APP);
    assert.equal(s.kind, 'error');
    assert.equal(showAgreementBanner(s), false);
    assert.equal(agreementScreenMode(s), 'error');
  }
});

test('isMissingRpc ignores a 404 status without an error', () => {
  assert.equal(isMissingRpc({ error: null, status: 404 }), false);
});

// --- status rows --------------------------------------------------------------------------------

test('zero rows means no kitchen: no banner', () => {
  for (const data of [[], null]) {
    const s = decideAgreementStatus({ data, error: null, status: 200 }, APP);
    assert.deepEqual(s, { kind: 'noKitchen' });
    assert.equal(showAgreementBanner(s), false);
  }
});

test('a kitchen that has accepted shows no banner', () => {
  const s = decideAgreementStatus({ data: [row({ accepted: true })], error: null, status: 200 }, APP);
  assert.equal(s.kind, 'accepted');
  assert.equal(showAgreementBanner(s), false);
  assert.equal(agreementScreenMode(s), 'accepted');
});

test('a kitchen that has not accepted shows the banner and the review screen', () => {
  const s = decideAgreementStatus({ data: [row()], error: null, status: 200 }, APP);
  assert.deepEqual(s, { kind: 'required', kitchenId: KID, currentVersion: APP, appHasCurrentText: true });
  assert.equal(showAgreementBanner(s), true);
  assert.equal(agreementScreenMode(s), 'review');
});

test('when the server version is not the app version, the screen asks for a reload', () => {
  const s = decideAgreementStatus({ data: [row({ current_version: '2027-01-final-1' })], error: null, status: 200 }, APP);
  assert.equal(s.kind, 'required');
  assert.equal(showAgreementBanner(s), true);
  assert.equal(agreementScreenMode(s), 'reload');
});

test('any unaccepted kitchen among several requires acceptance', () => {
  const other = '22222222-2222-2222-2222-222222222222';
  const s = decideAgreementStatus({ data: [row({ accepted: true }), row({ kitchen_id: other })], error: null, status: 200 }, APP);
  assert.equal(s.kind, 'required');
  assert.equal(s.kind === 'required' && s.kitchenId, other);
});

test('malformed rows are an error, not a banner', () => {
  for (const data of [{ accepted: false }, [{ kitchen_id: KID, current_version: APP }], [{ kitchen_id: KID, current_version: '', accepted: false }], ['x']]) {
    const s = decideAgreementStatus({ data, error: null, status: 200 }, APP);
    assert.equal(s.kind, 'error');
    assert.equal(showAgreementBanner(s), false);
  }
});

test('nothing loaded yet: no banner, loading screen', () => {
  assert.equal(showAgreementBanner(null), false);
  assert.equal(agreementScreenMode(null), 'loading');
});

// --- accepting ----------------------------------------------------------------------------------

const required: AgreementStatus = { kind: 'required', kitchenId: KID, currentVersion: APP, appHasCurrentText: true };

test('Accept sends the app version only when checked, idle and current', () => {
  assert.equal(versionToAccept({ status: required, checked: true, busy: false, appVersion: APP }), APP);
  assert.equal(versionToAccept({ status: required, checked: false, busy: false, appVersion: APP }), null);
  assert.equal(versionToAccept({ status: required, checked: true, busy: true, appVersion: APP }), null);
});

test('Accept is off for text that is not the current version', () => {
  const stale: AgreementStatus = { kind: 'required', kitchenId: KID, currentVersion: '2027-01-final-1', appHasCurrentText: false };
  assert.equal(versionToAccept({ status: stale, checked: true, busy: false, appVersion: APP }), null);
  // Even if the flag were wrong, the versions must match.
  const inconsistent: AgreementStatus = { kind: 'required', kitchenId: KID, currentVersion: '2027-01-final-1', appHasCurrentText: true };
  assert.equal(versionToAccept({ status: inconsistent, checked: true, busy: false, appVersion: APP }), null);
});

test('Accept is off when there is nothing to accept', () => {
  for (const status of [null, { kind: 'unavailable' }, { kind: 'noKitchen' }, { kind: 'error', message: 'x' }, { kind: 'accepted', kitchenId: KID, currentVersion: APP, appHasCurrentText: true }] as (AgreementStatus | null)[]) {
    assert.equal(versionToAccept({ status, checked: true, busy: false, appVersion: APP }), null);
  }
});

test('accept errors are classified by their server token', () => {
  assert.equal(classifyAcceptError({ error: { code: 'P0001', message: 'agreement_version_outdated' }, status: 400 }), 'outdated');
  assert.equal(classifyAcceptError({ error: { code: 'P0001', message: 'no_kitchen' }, status: 400 }), 'noKitchen');
  assert.equal(classifyAcceptError({ error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 }), 'unavailable');
  assert.equal(classifyAcceptError({ error: { code: '', message: 'Failed to fetch' }, status: 0 }), 'failed');
});

// --- refused sales and quotes ---------------------------------------------------------------------

test('an error carrying cook_agreement_required opens the agreement', () => {
  assert.equal(isCookAgreementRequired(new Error('cook_agreement_required')), true);
  assert.equal(isCookAgreementRequired(new Error('Quote refused: cook_agreement_required')), true);
  assert.equal(isCookAgreementRequired(Object.assign(new Error('Refused'), { code: 'cook_agreement_required' })), true);
});

test('other errors do not open the agreement', () => {
  for (const e of [new Error('Could not submit your quote.'), null, undefined, 'cook_agreement_required', { message: 42 }]) {
    assert.equal(isCookAgreementRequired(e), false);
  }
});

// --- create-plan for a customer request -----------------------------------------------------------

const refused = new Error('cook_agreement_required');
const statuses: AgreementStatus[] = [
  { kind: 'unavailable' },
  { kind: 'noKitchen' },
  { kind: 'error', message: 'x' },
  { kind: 'accepted', kitchenId: KID, currentVersion: APP, appHasCurrentText: true },
  required,
];

test('a plan for a request is not published while the agreement is unaccepted', async () => {
  let loads = 0;
  const action = await planPublishPreflight({ forRequest: true, asDraft: false, loadStatus: async () => { loads++; return required; } });
  assert.deepEqual(action, { kind: 'openAgreement', message: PLAN_NOT_PUBLISHED_AGREEMENT });
  assert.equal(loads, 1);
  // The stale-text case still opens the screen, which then asks for a reload.
  const stale: AgreementStatus = { kind: 'required', kitchenId: KID, currentVersion: '2027-01-final-1', appHasCurrentText: false };
  assert.equal((await planPublishPreflight({ forRequest: true, asDraft: false, loadStatus: async () => stale }))?.kind, 'openAgreement');
});

test('any other status lets a plan for a request go to the server', async () => {
  for (const status of statuses.filter((s) => s.kind !== 'required')) {
    assert.equal(await planPublishPreflight({ forRequest: true, asDraft: false, loadStatus: async () => status }), null);
  }
});

test('drafts and plans not tied to a request never load the status', async () => {
  const loadStatus = async (): Promise<AgreementStatus> => { throw new Error('must not load'); };
  assert.equal(await planPublishPreflight({ forRequest: false, asDraft: false, loadStatus }), null);
  assert.equal(await planPublishPreflight({ forRequest: true, asDraft: true, loadStatus }), null);
  assert.equal(await planPublishPreflight({ forRequest: false, asDraft: true, loadStatus }), null);
});

test('a refused plan link says whether the plan is already published', () => {
  assert.deepEqual(planSubmitErrorAction(refused, true), { kind: 'openAgreement', message: PLAN_PUBLISHED_NOT_LINKED_AGREEMENT });
  assert.deepEqual(planSubmitErrorAction(refused, false), { kind: 'openAgreement', message: PLAN_NOT_PUBLISHED_AGREEMENT });
  assert.match(PLAN_PUBLISHED_NOT_LINKED_AGREEMENT, /published but isn’t linked/);
  assert.match(PLAN_NOT_PUBLISHED_AGREEMENT, /wasn’t published/);
});

test('other plan errors only show their message', () => {
  const linkFailed = new Error('The plan was published, but it could not be linked to the customer request. Try again from the request.');
  assert.deepEqual(planSubmitErrorAction(linkFailed, true), { kind: 'toast', message: linkFailed.message });
  for (const e of [null, undefined, new Error(''), { message: 42 }]) {
    assert.deepEqual(planSubmitErrorAction(e, false), { kind: 'toast', message: 'Could not publish the plan' });
  }
});

// --- service request quotes ------------------------------------------------------------------------

test('a refused quote opens the agreement', () => {
  assert.deepEqual(quoteSubmitErrorAction(refused), { kind: 'openAgreement', message: QUOTE_AGREEMENT_REQUIRED });
  assert.deepEqual(quoteSubmitErrorAction(Object.assign(new Error('Refused'), { code: 'cook_agreement_required' })), { kind: 'openAgreement', message: QUOTE_AGREEMENT_REQUIRED });
});

test('other quote errors only show their message', () => {
  assert.deepEqual(quoteSubmitErrorAction(new Error('This request is closed.')), { kind: 'toast', message: 'This request is closed.' });
  assert.deepEqual(quoteSubmitErrorAction(undefined), { kind: 'toast', message: 'Could not send quote' });
});
