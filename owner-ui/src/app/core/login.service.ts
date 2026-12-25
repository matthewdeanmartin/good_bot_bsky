import { Injectable, inject } from '@angular/core';
import { Browser } from './browser';
import { OwnerApi } from './owner-api.service';
import type { LoginRequest } from './owner-api.service';

export class LoginError extends Error {}

const PENDING = 'gb.login';
const PROBLEMS: Readonly<Record<string, string>> = {
  expired: 'This sign-in took too long or was already used. Start again.',
  denied: 'Bluesky did not get your approval. Nothing was changed.',
  wrong_server: 'The answer came from the wrong server. Nothing was saved. Start again.',
  exchange_failed: 'Bluesky did not complete the sign-in. Try again.',
  bad_response: 'Bluesky gave an answer Good Bot does not understand. Try again later.',
  different_account:
    'You signed in as a different Bluesky account. Nothing was changed. Switch accounts on Bluesky, then try again.',
  excess_scopes: 'Bluesky granted more than Good Bot may hold, so Good Bot gave it back.',
  missing_scopes:
    'Some permissions were not approved, so nothing was saved. Try again and leave every box ticked.',
};

/**
 * Bluesky logins. The Worker talks to Bluesky and keeps the tokens. This
 * browser only holds a one-time claim, which proves it began the login.
 */
@Injectable({ providedIn: 'root' })
export class BlueskyLogin {
  private readonly api = inject(OwnerApi);
  private readonly browser = inject(Browser);

  async begin(request: LoginRequest): Promise<void> {
    const { url, claim } = await this.api.startLogin({
      ...request,
      handle: request.handle.trim().replace(/^@/, '').toLowerCase(),
    });
    if (!URL.canParse(url) || new URL(url).protocol !== 'https:')
      throw new LoginError('The Worker returned an unusable sign-in address.');
    this.browser.session.setItem(PENDING, JSON.stringify({ claim, purpose: request.purpose }));
    this.browser.navigate(url);
  }
  /** What this browser was doing, for wording errors. */
  purpose(): string | null {
    return this.pending()?.purpose ?? null;
  }
  async complete(params: URLSearchParams) {
    const pending = this.pending();
    this.browser.session.removeItem(PENDING);
    const problem = params.get('error');
    if (problem) throw new LoginError(PROBLEMS[problem] ?? 'Bluesky could not sign you in.');
    const ticket = params.get('ticket');
    if (!pending || !ticket)
      throw new LoginError('No sign-in is in progress in this tab. Start again.');
    return this.api.finishLogin(ticket, pending.claim);
  }
  private pending(): { claim: string; purpose: string } | null {
    try {
      const saved = JSON.parse(this.browser.session.getItem(PENDING) ?? 'null') as {
        claim?: unknown;
        purpose?: unknown;
      } | null;
      return typeof saved?.claim === 'string' && typeof saved.purpose === 'string'
        ? { claim: saved.claim, purpose: saved.purpose }
        : null;
    } catch {
      return null;
    }
  }
}
