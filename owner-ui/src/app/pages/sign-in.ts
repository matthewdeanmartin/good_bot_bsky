import { OwnerApi } from '../core/owner-api.service';
import { SessionStore } from '../core/session.store';
import { Router } from '@angular/router';
import { Notice } from '../ui/notice';
import { feedback } from '../core/feedback';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { BlueskyLogin } from '../core/login.service';

/** "I'm me, because Bluesky says so": sign in with one of your own accounts. */
@Component({
  selector: 'app-sign-in',
  imports: [ReactiveFormsModule, Notice],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="narrow panel">
      <h2>Sign in</h2>
      @if (api.unavailable()) {
        <app-notice kind="warning"
          >Good Bot could not check your saved sign-in. Your cookie may still be valid.</app-notice
        >
        <button class="usa-button" type="button" [disabled]="busy()" (click)="retry()">
          Check again
        </button>
      } @else {
        <p>
          Use your owner account or an approved administrator. If Bluesky opens the courier account,
          switch accounts there first.
        </p>
        <p>
          On the local HTTPS site this browser remembers you for up to 365 days, across tabs and
          restarts. Sign out when using a shared device.
        </p>
        <form [formGroup]="form" (ngSubmit)="submit()">
          <label class="usa-label" for="handle">Your handle</label>
          <input
            class="usa-input"
            id="handle"
            formControlName="handle"
            placeholder="you.bsky.social"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
          />
          <button class="usa-button" type="submit" [disabled]="form.invalid || busy()">
            {{ busy() ? 'Opening Bluesky…' : 'Sign in with Bluesky' }}
          </button>
        </form>
      }
      @if (error(); as message) {
        <app-notice kind="error">{{ message }}</app-notice>
      }
    </section>
  `,
})
export class SignInPage {
  protected readonly api = inject(OwnerApi);
  private readonly sessions = inject(SessionStore);
  private readonly router = inject(Router);
  async retry() {
    this.busy.set(true);
    try {
      await this.api.resume();
      if (this.sessions.signedIn()) await this.router.navigateByUrl('/accounts');
    } finally {
      this.busy.set(false);
    }
  }
  private readonly login = inject(BlueskyLogin);
  protected readonly form = new FormGroup({
    handle: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
  });
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  async submit(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      if (this.sessions.proxied) {
        await this.api.resume();
        if (this.sessions.signedIn()) {
          await this.router.navigateByUrl('/accounts');
          return;
        }
        if (this.api.unavailable()) {
          this.busy.set(false);
          return;
        }
      }
      await this.login.begin({ purpose: 'sign-in', handle: this.form.getRawValue().handle });
    } catch (err) {
      this.error.set(feedback(err, 'Could not start the sign-in.'));
      this.busy.set(false);
    }
  }
}
