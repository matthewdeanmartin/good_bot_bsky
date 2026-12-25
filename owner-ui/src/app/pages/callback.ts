import type { OnInit } from '@angular/core';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Browser } from '../core/browser';
import { courierProblem } from '../core/courier-setup';
import { feedback } from '../core/feedback';
import { BlueskyLogin } from '../core/login.service';
import { ApiError } from '../core/owner-api.service';
import { SessionStore } from '../core/session.store';
import { Notice } from '../ui/notice';

/** Where Bluesky's sign-in ends: finishes sign-in, connect or courier. */
@Component({
  selector: 'app-callback',
  imports: [RouterLink, Notice],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (error(); as message) {
      <h2>That didn't work</h2>
      <app-notice kind="error">{{ message }}</app-notice>
      @if (isCourier()) {
        <a class="usa-link" routerLink="/courier">Back to Courier account</a>
      } @else {
        <a class="usa-link" routerLink="/">Back</a>
      }
    } @else {
      <p role="status">Finishing with Bluesky…</p>
    }
  `,
})
export class CallbackPage implements OnInit {
  private readonly sessions = inject(SessionStore);
  private readonly login = inject(BlueskyLogin);
  private readonly router = inject(Router);
  private readonly browser = inject(Browser);
  protected readonly isCourier = signal(false);
  protected readonly error = signal<string | null>(null);

  ngOnInit(): void {
    void this.finish();
  }

  async finish(): Promise<void> {
    this.isCourier.set(this.login.purpose() === 'courier');
    try {
      const purpose = await this.login.complete(new URLSearchParams(this.browser.search()));
      if (purpose === 'courier') {
        await this.router.navigateByUrl('/courier');
        return;
      }
      const pending = this.browser.session.getItem('pending_mcp');
      this.browser.session.removeItem('pending_mcp');
      await this.router.navigateByUrl(
        purpose === 'sign-in' && pending ? '/authorize?' + pending : '/accounts',
      );
    } catch (err) {
      const current = this.sessions.session();
      if (err instanceof ApiError && err.code === 'not_owner' && current)
        this.error.set(
          'Bluesky returned an account without admin access. Your existing Good Bot session is still active as ' +
            current.owner +
            '.',
        );
      else if (err instanceof ApiError && this.isCourier())
        this.error.set(courierProblem(err.code));
      else this.error.set(feedback(err));
    }
  }
}
