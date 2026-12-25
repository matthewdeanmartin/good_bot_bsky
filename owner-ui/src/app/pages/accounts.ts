import { feedback } from '../core/feedback';
import { Notice } from '../ui/notice';
import { Permission } from '../ui/permission';
import type { OnInit } from '@angular/core';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { BlueskyLogin } from '../core/login.service';
import type { Account, AccountPatch } from '../core/owner-api.service';
import { OwnerApi } from '../core/owner-api.service';

/** Connected accounts: connect, edit settings, re-verify, revoke, purge. */
@Component({
  selector: 'app-accounts',
  imports: [ReactiveFormsModule, Notice, Permission],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2>Accounts</h2>
    <p>
      Manage the Bluesky accounts Dot can read. Use ⓘ to review each permission. Changes save
      immediately.
    </p>
    @if (error(); as message) {
      <app-notice kind="error" heading="Account request failed"
        >{{ message }}
        <button type="button" class="usa-button usa-button--unstyled" (click)="load()">
          Reload accounts
        </button>
      </app-notice>
    }
    @if (busy()) {
      <p role="status">{{ busy() }}</p>
    }
    @if (saved()) {
      <app-notice kind="success">{{ saved() }}</app-notice>
    }
    @if (warning()) {
      <app-notice kind="warning">{{ warning() }}</app-notice>
    }
    @if (accounts().length) {
      <table class="usa-table usa-table--borderless usa-table--stacked">
        <caption>
          Connected accounts ({{
            accounts().length
          }})
        </caption>
        <thead>
          <tr>
            <th scope="col">Account</th>
            <th scope="col">Access &amp; health</th>
            <th scope="col">Permissions</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          @for (a of accounts(); track a.id) {
            <tr>
              <th scope="row" data-label="Account">
                <strong>{{ a.label }}</strong><br />{{ a.handle }}<br />{{ a.purpose }}
              </th>
              <td data-label="Access & health">
                read only<br />
                <span
                  class="usa-tag"
                  [class.good]="a.health === 'ok' && a.status === 'active'"
                  [class.bad]="a.health !== 'ok' || a.status === 'revoked'"
                  >{{ a.status === 'revoked' ? 'revoked' : a.health }}</span
                >
              </td>
              <td data-label="Permissions">
                @for (p of permissions; track p.id) {
                  <app-permission
                    [key]="a.id + '-' + p.id"
                    [label]="p.label"
                    [account]="a.label"
                    [help]="p.help"
                    [checked]="a[p.id]"
                    [disabled]="!!busy() || (p.id !== 'courier_ok' && a.status !== 'active')"
                    (permissionChange)="change(a, p.id)"
                  />
                }
              </td>
              <td data-label="Actions">
                <div class="actions">
                  @if (a.status === 'active') {
                    <button
                      class="usa-button usa-button--outline"
                      type="button"
                      [disabled]="!!busy()"
                      (click)="verify(a)"
                    >
                      Check
                    </button>
                    <button
                      class="usa-button usa-button--unstyled"
                      type="button"
                      [disabled]="!!busy()"
                      (click)="revoke(a)"
                    >
                      Revoke
                    </button>
                  }
                  <button
                    class="usa-button usa-button--unstyled"
                    type="button"
                    [disabled]="!!busy()"
                    (click)="reconnect(a)"
                  >
                    Reconnect
                  </button>
                  <button
                    class="usa-button usa-button--unstyled danger"
                    type="button"
                    [disabled]="!!busy()"
                    (click)="purge(a)"
                  >
                    Remove
                  </button>
                </div>
              </td>
            </tr>
          }
        </tbody>
      </table>
    } @else if (!busy() && !error()) {
      <app-notice>No accounts connected yet.</app-notice>
    }
    <section class="panel">
      <h3>Connect an account</h3>
      <p>
        Sign in as the account on Bluesky and approve read access. Bluesky enforces the limit: Good
        Bot cannot post, like, follow or send messages as you.
      </p>
      <form [formGroup]="form" (ngSubmit)="connect()">
        <div class="form-grid">
          <div>
            <label class="usa-label" for="c-handle">Handle (required)</label>
            <input
              class="usa-input"
              id="c-handle"
              formControlName="handle"
              placeholder="you.bsky.social"
              autocapitalize="none"
              spellcheck="false"
            />
          </div>
          <div>
            <label class="usa-label" for="c-label">Label (required)</label>
            <input
              class="usa-input"
              id="c-label"
              formControlName="label"
              placeholder="personal"
              aria-describedby="label-help"
              [class.usa-input--error]="form.controls.label.dirty && form.controls.label.invalid"
              [attr.aria-invalid]="form.controls.label.dirty && form.controls.label.invalid"
            />
            <div id="label-help" class="usa-hint">
              Choose a unique name of 1–32 lowercase letters or digits. Hyphens and underscores are
              allowed after the first character.
            </div>
          </div>
          <div>
            <label class="usa-label" for="c-purpose">Purpose (optional)</label>
            <input
              class="usa-input"
              id="c-purpose"
              formControlName="purpose"
              placeholder="Family and hobbies"
            />
          </div>
        </div>
        <button
          type="submit"
          class="usa-button"
          [disabled]="form.invalid || !!busy()"
          aria-describedby="connect-help"
        >
          Connect
        </button>
        <span
          class="usa-hint"
          [class.usa-error-message]="form.dirty && form.invalid"
          id="connect-help"
          role="status"
        >
          @if (form.controls.handle.invalid) {
            Enter the full handle, such as you.bsky.social.
          } @else if (form.controls.label.hasError('required')) {
            Enter a label for this account.
          } @else if (form.controls.label.invalid) {
            Invalid label. Start with a lowercase letter or digit and use only lowercase letters,
            digits, hyphens or underscores (32 characters max).
          } @else if (form.controls.purpose.invalid) {
            Shorten the purpose to 500 characters or fewer.
          }
        </span>
      </form>
    </section>
  `,
})
export class AccountsPage implements OnInit {
  private readonly api = inject(OwnerApi);
  private readonly login = inject(BlueskyLogin);

  protected readonly busy = signal('');
  protected readonly warning = signal('');
  protected readonly saved = signal('');
  protected readonly permissions = [
    {
      id: 'approver',
      label: 'Approver',
      help: 'Grants full admin sign-in while this account is active. If Dot messages this account, you can reply STOP to pause agent activity. Configured owners keep sign-in access even when this is off.',
    },
    {
      id: 'courier_ok',
      label: 'Allow messages from Dot',
      help: 'Allows Dot to send chat messages to this account. Dot’s Courier account must also follow it. To keep this account separate, leave this off and make sure Dot does not follow it.',
    },
    {
      id: 'discovery',
      label: 'Discover people',
      help: 'Lets Dot suggest people from feeds and threads. Saves who interacts with this account for private follow reviews. Good Bot checks public profiles and posts. Set filters and a shared daily review limit in People. Dot can save private verdicts and notes. Only you decide whom to follow.',
    },
    {
      id: 'secondary_attention',
      label: 'Secondary account alerts',
      help: 'Lets Secretary check for unread chats and unanswered mentions when asked. It leaves read markers alone. No automatic alerts are sent. Unavailable for configured owner accounts.',
    },
  ] as const;
  protected readonly accounts = signal<Account[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly form = new FormGroup({
    handle: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.pattern(/^\s*@?[^\s@/]+\.[^\s@/]+\s*$/)],
    }),
    label: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.pattern(/^[a-z0-9][a-z0-9_-]{0,31}$/)],
    }),
    purpose: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(500)] }),
  });

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    await this.run(async () => {
      this.accounts.set(await this.api.listAccounts());
    }, 'Loading accounts…');
  }

  async connect(): Promise<void> {
    if (this.form.invalid) return;
    const v = this.form.getRawValue();
    await this.run(() =>
      this.login.begin({ purpose: 'connect', handle: v.handle, label: v.label, about: v.purpose }),
    );
  }

  /** Fresh authorization for the same account. Stored history stays. */
  async reconnect(account: Account): Promise<void> {
    await this.run(() =>
      this.login.begin({ purpose: 'connect', handle: account.handle, reconnect: account.id }),
    );
  }

  protected change(a: Account, id: (typeof this.permissions)[number]['id']): void {
    void this.update(a, { [id]: !a[id] });
  }
  async update(account: Account, patch: AccountPatch): Promise<void> {
    await this.run(async () => {
      this.replace(await this.api.updateAccount(account.id, patch));
      this.saved.set('Permissions saved for ' + account.label + '.');
    });
  }

  async verify(account: Account): Promise<void> {
    await this.run(async () => {
      const checked = await this.api.verifyAccount(account.id);
      this.replace(checked);
      if (checked.health === 'ok') this.saved.set(account.label + ' is healthy.');
      else
        this.warning.set(
          account.label +
            ' reported ' +
            checked.health +
            '. Reconnect the account if this continues.',
        );
    });
  }

  async revoke(account: Account): Promise<void> {
    if (!confirm(`Revoke Good Bot's access to ${account.handle}?`)) return;
    await this.run(async () => {
      const result = await this.api.revokeAccount(account.id);
      this.replace(result.account);
      if (!result.revoked_upstream)
        this.warning.set(
          'Local access removed. Remove Good Bot in Bluesky under Settings, Privacy and security, too.',
        );
      else this.saved.set('Access revoked for ' + account.label + '.');
    });
  }

  async purge(account: Account): Promise<void> {
    if (!confirm(`Remove ${account.handle} and everything Good Bot stored about it?`)) return;
    await this.run(async () => {
      await this.api.purgeAccount(account.id);
      this.saved.set(account.label + ' removed.');
      this.accounts.update((list) => list.filter((a) => a.id !== account.id));
    });
  }

  private replace(account: Account): void {
    this.accounts.update((list) => list.map((a) => (a.id === account.id ? account : a)));
  }

  private async run(work: () => Promise<void>, activity = 'Updating account…'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(activity);
    this.saved.set('');
    this.warning.set('');
    this.error.set(null);
    try {
      await work();
    } catch (err) {
      this.error.set(feedback(err));
    } finally {
      this.busy.set('');
    }
  }
}
