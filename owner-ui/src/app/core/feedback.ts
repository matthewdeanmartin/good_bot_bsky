import { ApiError } from './owner-api.service';
import { LoginError } from './login.service';

const remedies: Record<string, string> = {
  network_error: 'Check the network and the configured Worker, then retry.',
  no_session: 'Sign in again to continue.',
  primary_account: 'Secondary alerts are for accounts outside the configured owner list.',
  unknown_handle: 'Bluesky does not know that handle. Check the spelling.',
  invalid_handle: 'Enter a full handle, such as you.bsky.social.',
  not_owner: 'That account is not one of the owner accounts.',
  already_connected: 'That account is already connected.',
  different_account: 'You signed in as a different Bluesky account. Nothing was changed.',
  label_taken: 'Another account already uses that label.',
  is_courier: 'That account is the courier. Dot must not read through the account it sends from.',
  bluesky_unavailable: 'Bluesky or that account’s server did not answer. Try again later.',
  expired: 'This sign-in took too long or was already used. Start again.',
  rate_limited: 'Wait before retrying. The server did not provide a reset time.',
};
export function feedback(
  err: unknown,
  fallback = 'Unknown error. Check the current state before retrying.',
): string {
  if (err instanceof ApiError) return (remedies[err.code] ?? fallback) + ' Error: ' + err.code;
  if (err instanceof LoginError) return err.message;
  return fallback;
}
