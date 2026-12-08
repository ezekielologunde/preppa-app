import { supabase } from './supabase';
import { COOK_AGREEMENT_VERSION } from './cookAgreement';
import {
  ACCEPT_FAILURE_MESSAGES,
  STATUS_LOAD_ERROR,
  classifyAcceptError,
  decideAgreementStatus,
  type AcceptFailure,
  type AgreementStatus,
} from './cookAgreementGateLogic';

/**
 * Cook Agreement re-acceptance RPCs. Decisions live in cookAgreementGateLogic.ts.
 * Until the database change is applied the status RPC does not exist, and this reports
 * { kind: 'unavailable' }, which shows nothing.
 */
export async function fetchCookAgreementStatus(): Promise<AgreementStatus> {
  try {
    const { data, error, status } = await supabase.rpc('my_cook_agreement_status');
    return decideAgreementStatus({ data, error, status }, COOK_AGREEMENT_VERSION);
  } catch {
    return { kind: 'error', message: STATUS_LOAD_ERROR };
  }
}

export class AcceptAgreementError extends Error {
  readonly failure: AcceptFailure;
  constructor(failure: AcceptFailure) {
    super(ACCEPT_FAILURE_MESSAGES[failure]);
    this.name = 'AcceptAgreementError';
    this.failure = failure;
  }
}

/** Record acceptance of `version`. Throws AcceptAgreementError. */
export async function acceptCookAgreement(version: string): Promise<void> {
  let res;
  try {
    res = await supabase.rpc('accept_cook_agreement', { p_version: version });
  } catch {
    throw new AcceptAgreementError('failed');
  }
  if (res.error) throw new AcceptAgreementError(classifyAcceptError({ error: res.error, status: res.status }));
}
