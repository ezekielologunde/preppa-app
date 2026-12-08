// Decisions for Cook Agreement re-acceptance (preppa-agreement-reaccept-design.md, "What the cook sees").
//
// Pure: no React, no Supabase. cookAgreementGate.ts feeds the RPC results in; My Hub's banner and
// app/hub/agreement.tsx read the answers; tests/cookAgreementGate.test.ts pins them.
//
// The app ships before the database change. Until my_cook_agreement_status exists, every answer
// here is "show nothing": no banner, no error.

/** Token the server puts in the error message when it refuses a new sale or quote. */
export const COOK_AGREEMENT_REQUIRED = 'cook_agreement_required';

/** Errors raised by accept_cook_agreement(p_version). */
export const AGREEMENT_VERSION_OUTDATED = 'agreement_version_outdated';
export const NO_KITCHEN = 'no_kitchen';

/** Banner copy on My Hub. */
export const AGREEMENT_BANNER_TEXT = 'The Cook Agreement changed. Accept it to keep taking new orders.';

/** One line on what changed in the current version. */
export const AGREEMENT_WHAT_CHANGED = 'What changed: you now disclose every major allergen in a dish when you list it.';

/** The shape of a Supabase RPC response that these decisions need. */
export interface RpcResult {
  data: unknown;
  error: { code?: string | null; message?: string | null } | null;
  status?: number | null;
}

export type AgreementStatus =
  /** The RPC is not deployed yet. Show nothing. */
  | { kind: 'unavailable' }
  /** The caller has no kitchen. Nothing to accept. */
  | { kind: 'noKitchen' }
  | { kind: 'accepted'; kitchenId: string; currentVersion: string; appHasCurrentText: boolean }
  /** appHasCurrentText is false when this build's COOK_AGREEMENT is not the server's current version. */
  | { kind: 'required'; kitchenId: string; currentVersion: string; appHasCurrentText: boolean }
  | { kind: 'error'; message: string };

export const STATUS_LOAD_ERROR = 'Couldn’t check the Cook Agreement. Check your connection and try again.';

/**
 * True when the RPC itself does not exist yet: PostgREST's "function not in the schema cache"
 * (PGRST202, HTTP 404) or Postgres's undefined_function (42883).
 */
export function isMissingRpc(res: Pick<RpcResult, 'error' | 'status'>): boolean {
  const code = res.error?.code ?? '';
  if (code === 'PGRST202' || code === '42883') return true;
  return !!res.error && res.status === 404;
}

/** Read my_cook_agreement_status() into one decision. appVersion is this build's COOK_AGREEMENT_VERSION. */
export function decideAgreementStatus(res: RpcResult, appVersion: string): AgreementStatus {
  if (res.error) {
    if (isMissingRpc(res)) return { kind: 'unavailable' };
    return { kind: 'error', message: STATUS_LOAD_ERROR };
  }
  if (res.data == null) return { kind: 'noKitchen' };
  if (!Array.isArray(res.data)) return { kind: 'error', message: STATUS_LOAD_ERROR };
  if (res.data.length === 0) return { kind: 'noKitchen' };
  const rows = res.data as unknown[];
  for (const row of rows) {
    if (!isStatusRow(row)) return { kind: 'error', message: STATUS_LOAD_ERROR };
  }
  const typed = rows as StatusRow[];
  // A cook with more than one kitchen: acceptance is needed while any of them has not accepted.
  const pending = typed.find((r) => !r.accepted);
  const row = pending ?? typed[0];
  const appHasCurrentText = row.current_version === appVersion;
  return pending
    ? { kind: 'required', kitchenId: row.kitchen_id, currentVersion: row.current_version, appHasCurrentText }
    : { kind: 'accepted', kitchenId: row.kitchen_id, currentVersion: row.current_version, appHasCurrentText };
}

interface StatusRow { kitchen_id: string; current_version: string; accepted: boolean }

function isStatusRow(v: unknown): v is StatusRow {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.kitchen_id === 'string' && typeof r.current_version === 'string' && r.current_version !== '' && typeof r.accepted === 'boolean';
}

/** My Hub banner: only for a cook with a kitchen who has not accepted. Loading and errors show nothing. */
export function showAgreementBanner(status: AgreementStatus | null): boolean {
  return status?.kind === 'required';
}

/** What app/hub/agreement.tsx renders. */
export type AgreementScreenMode = 'loading' | 'unavailable' | 'noKitchen' | 'error' | 'accepted' | 'reload' | 'review';

export function agreementScreenMode(status: AgreementStatus | null): AgreementScreenMode {
  if (!status) return 'loading';
  switch (status.kind) {
    case 'unavailable': return 'unavailable';
    case 'noKitchen': return 'noKitchen';
    case 'error': return 'error';
    case 'accepted': return 'accepted';
    case 'required': return status.appHasCurrentText ? 'review' : 'reload';
  }
}

/**
 * The version to send to accept_cook_agreement, or null when Accept must stay off.
 * Only the version this build shows, and only when it is the server's current one.
 */
export function versionToAccept(input: { status: AgreementStatus | null; checked: boolean; busy: boolean; appVersion: string }): string | null {
  const { status, checked, busy, appVersion } = input;
  if (busy || !checked) return null;
  if (status?.kind !== 'required' || !status.appHasCurrentText) return null;
  if (status.currentVersion !== appVersion) return null;
  return appVersion;
}

export type AcceptFailure = 'outdated' | 'noKitchen' | 'unavailable' | 'failed';

export function classifyAcceptError(res: Pick<RpcResult, 'error' | 'status'>): AcceptFailure {
  const message = res.error?.message ?? '';
  if (message.includes(AGREEMENT_VERSION_OUTDATED)) return 'outdated';
  if (message.includes(NO_KITCHEN)) return 'noKitchen';
  if (isMissingRpc(res)) return 'unavailable';
  return 'failed';
}

export const ACCEPT_FAILURE_MESSAGES: Readonly<Record<AcceptFailure, string>> = Object.freeze({
  outdated: 'The Cook Agreement was just updated. Reload to read the current version.',
  noKitchen: 'We couldn’t find your kitchen, so there is nothing to accept.',
  unavailable: 'Accepting isn’t available yet. Please try again later.',
  failed: 'Couldn’t record your acceptance. Check your connection and try again.',
});

/** True when a server error refused a new sale or quote because the agreement is not accepted. */
export function isCookAgreementRequired(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { message?: unknown; code?: unknown };
  if (err.code === COOK_AGREEMENT_REQUIRED) return true;
  return typeof err.message === 'string' && err.message.includes(COOK_AGREEMENT_REQUIRED);
}

/** What a screen does with a refusal or failure: send the cook to /hub/agreement, or only show a toast. */
export type GateAction = { kind: 'openAgreement'; message: string } | { kind: 'toast'; message: string };

export const PLAN_NOT_PUBLISHED_AGREEMENT = 'Your plan wasn’t published. Accept the updated Cook Agreement, then tap Publish plan again.';
export const PLAN_PUBLISHED_NOT_LINKED_AGREEMENT = 'Your plan was published but isn’t linked to the request yet. Accept the updated Cook Agreement, then tap Publish plan again to link it.';
export const QUOTE_AGREEMENT_REQUIRED = 'Your quote wasn’t sent. Accept the updated Cook Agreement to send quotes.';

function errorText(e: unknown, fallback: string): string {
  const m = e && typeof e === 'object' ? (e as { message?: unknown }).message : undefined;
  return typeof m === 'string' && m ? m : fallback;
}

/**
 * create-plan, before anything is saved. A plan that answers a customer request is not published
 * while the cook has an unaccepted agreement: linking it would be refused, leaving a published plan
 * that answers nothing. Drafts and plans not tied to a request never load the status.
 */
export async function planPublishPreflight(input: {
  forRequest: boolean;
  asDraft: boolean;
  loadStatus: () => Promise<AgreementStatus>;
}): Promise<GateAction | null> {
  if (input.asDraft || !input.forRequest) return null;
  const status = await input.loadStatus();
  // Only a definite "not accepted" stops the publish. If the status can't be read, the server decides.
  return status.kind === 'required' ? { kind: 'openAgreement', message: PLAN_NOT_PUBLISHED_AGREEMENT } : null;
}

/**
 * create-plan, after a save failed. `published` is true when the plan is live, whether from this
 * attempt or an earlier one on the same screen (the screen keeps that plan's id, so tapping
 * Publish plan again updates it instead of creating another).
 */
export function planSubmitErrorAction(e: unknown, published: boolean): GateAction {
  if (isCookAgreementRequired(e)) {
    return { kind: 'openAgreement', message: published ? PLAN_PUBLISHED_NOT_LINKED_AGREEMENT : PLAN_NOT_PUBLISHED_AGREEMENT };
  }
  return { kind: 'toast', message: errorText(e, 'Could not publish the plan') };
}

/** Service request quote form, after submit-quote failed. */
export function quoteSubmitErrorAction(e: unknown): GateAction {
  if (isCookAgreementRequired(e)) return { kind: 'openAgreement', message: QUOTE_AGREEMENT_REQUIRED };
  return { kind: 'toast', message: errorText(e, 'Could not send quote') };
}
