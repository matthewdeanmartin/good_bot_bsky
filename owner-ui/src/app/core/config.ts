import { InjectionToken } from '@angular/core';

// Angular substitutes this build-time value for a staging Owner UI.
declare const GOOD_BOT_API: string | undefined;

/** Where the good_bot Worker's `/owner/*` API lives (`make dev` serves 8788). */
export const API_BASE = new InjectionToken<string>('API_BASE', {
  providedIn: 'root',
  factory: () => (typeof GOOD_BOT_API === 'string' ? GOOD_BOT_API : 'http://127.0.0.1:8788'),
});
