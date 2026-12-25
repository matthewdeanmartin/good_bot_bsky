import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { instructions, courierProblem } from '../core/courier-setup';
import { feedback } from '../core/feedback';
import { RouterLink } from '@angular/router';
import { BlueskyLogin } from '../core/login.service';
import { OwnerApi, ApiError } from '../core/owner-api.service';
import type { CourierState } from '../core/owner-api.service';
import { SessionStore } from '../core/session.store';
import { Notice } from '../ui/notice';

abstract class CourierStatus {
  private readonly api = inject(OwnerApi);
  protected readonly state = signal<CourierState | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  constructor() {
    void this.refresh();
  }
  async refresh(command?: object) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.state.set(await this.api.courier(command));
    } catch (e) {
      this.state.set(null);
      this.error.set(
        (command
          ? 'Change not confirmed. Check the current state before trying again.'
          : 'Could not check the Courier account. Try again.') +
          (e instanceof ApiError ? ' Error: ' + e.code : ''),
      );
    } finally {
      this.busy.set(false);
    }
  }
}

@Component({
  selector: 'app-control',
  imports: [Notice],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: ` <h2>Control</h2>
    <p>
      Pause all agent tool calls and account polling across Good Bot. You can still use this console
      to review accounts and revoke connections.
    </p>
    @if (error()) {
      <app-notice kind="error">{{ error() }}</app-notice>
    }
    @if (busy()) {
      <p role="status">Checking agent activity…</p>
    }
    @if (state(); as s) {
      <app-notice
        [kind]="s.paused ? 'warning' : 'info'"
        [heading]="s.paused ? 'Agent activity paused' : 'Agent activity allowed'"
      >
        {{
          s.paused
            ? 'Resume only when you are ready to allow access again.'
            : 'Pausing keeps your accounts and connections in place.'
        }}
      </app-notice>
    }
    <div class="actions">
      @if (state()?.paused) {
        <button
          class="usa-button"
          type="button"
          [disabled]="busy()"
          (click)="refresh({ paused: false })"
        >
          Resume agent activity
        </button>
      } @else {
        <button
          class="usa-button usa-button--secondary"
          type="button"
          [disabled]="busy()"
          (click)="refresh({ paused: true })"
        >
          Pause all agent activity
        </button>
      }
      <button
        class="usa-button usa-button--outline"
        type="button"
        [disabled]="busy()"
        (click)="refresh()"
      >
        Check again
      </button>
    </div>`,
})
export class ControlPage extends CourierStatus {}

@Component({
  selector: 'app-courier',
  imports: [Notice, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: ` <div class="section-head">
      <h2>Courier account</h2>
      <button
        class="usa-button usa-button--outline"
        type="button"
        [disabled]="busy()"
        (click)="refresh()"
      >
        Check again
      </button>
    </div>
    <p>
      This is the Bluesky account Dot uses to send and answer private chats. It cannot post. Dot can
      read feeds without it. You can pause all activity in
      <a class="usa-link" routerLink="/control">Control</a>.
    </p>
    @if (busy()) {
      <p role="status">Checking the Courier account…</p>
    }
    @if (error()) {
      <app-notice kind="error">{{ error() }}</app-notice>
    }
    @if (state(); as s) {
      <app-notice
        [kind]="s.paused || s.error ? 'warning' : s.ready ? 'success' : 'info'"
        [heading]="
          s.paused ? 'Agent activity paused' : s.ready ? 'Dot can send messages' : 'Sending is off'
        "
      >
        {{
          s.handle ?? (s.account ? 'Courier account connected.' : 'No Courier account connected.')
        }}
        @if (s.checks?.length) {
          <p>Before Dot can send messages, change this on Bluesky as {{ s.handle }}:</p>
          <ul>
            @for (step of steps(s.checks ?? []); track step) {
              <li>{{ step }}</li>
            }
          </ul>
          <p>Then select Check again.</p>
        } @else if (s.missing?.length) {
          <p>
            Dot needs to follow the accounts below because you turned on
            <strong>Allow messages from Dot</strong> for them. You don’t need to follow Dot back.
          </p>
          <ul>
            @for (target of s.missing; track target.handle) {
              <li>
                <strong>{{ target.handle }}</strong>
              </li>
            }
          </ul>
          <p>
            Follow each one on Bluesky as {{ s.handle }}, then select Check again. To leave an
            account out, turn off <strong>Allow messages from Dot</strong> on
            <a class="usa-link" routerLink="/accounts">Accounts</a>.
          </p>
        } @else if (s.error) {
          {{ explain(s.error) }}
        }
      </app-notice>
      <fieldset class="usa-fieldset" [disabled]="busy()">
        @if (!s.account) {
          <h3>Connect Dot’s Bluesky account</h3>
          <p>
            Use a separate account for Dot. Enter its handle and sign in as Dot on Bluesky. You’ll
            choose who Dot can message after you connect.
          </p>
          <label class="usa-label"
            >Dot’s handle
            <input
              class="usa-input"
              #handle
              placeholder="your-dot.bsky.social"
              autocapitalize="none"
              spellcheck="false"
          /></label>
          <button class="usa-button" type="button" (click)="connect(handle.value)">
            Connect Courier account
          </button>
        } @else {
          @if (s.ready && s.handle) {
            <h3>Search and mute spam</h3>
            @if (s.moderation) {
              <p>
                Dot can search, mute and unmute as {{ s.handle }}. Your other accounts are
                unaffected.
              </p>
            } @else {
              <p>
                To let Dot hide spam in its own searches, sign in as
                <strong>{{ s.handle }}</strong> and approve search and mute permissions. Your other
                accounts and approved recipients stay the same.
              </p>
              <button class="usa-button" type="button" (click)="connect(s.handle, true)">
                Enable search and muting
              </button>
            }
            <p>
              Dot needs the Courier role. Mutes also silence notifications on this account and last
              until undone.
            </p>
          }
          @if (
            (s.pins && !owners().length) ||
            (s.error === 'missing_follow' && !s.missing?.length) ||
            s.error === 'blocked_account'
          ) {
            <h3>Set up your own inbox first</h3>
            <p>
              Dot needs one of your accounts to receive a copy when Dot messages someone else. You
              can start with just yourself.
            </p>
            <ol>
              <li>
                Open <a class="usa-link" routerLink="/accounts">Accounts</a>. On your own account
                @if (session(); as signedIn) {
                  (for example, <strong>{{ signedIn.owner }}</strong>)
                }
                turn on <strong>Approver</strong> and <strong>Allow messages from Dot</strong>.
                Approver also gives that account access to this console.
              </li>
              <li>
                On Bluesky, sign in as <strong>{{ s.handle ?? 'Dot' }}</strong> and follow your own
                account.
              </li>
              <li>Return here and select <strong>Check again</strong>.</li>
            </ol>
            <p>
              Dot must follow every account you’ve allowed it to message. Keep other people off
              Dot’s follow list unless you want them included.
            </p>
          }
          @if (s.pins && s.contacts.length) {
            <h3>Who Dot can message</h3>
            <p>
              This list comes from the accounts Dot follows on Bluesky. To remove someone, unfollow
              them as Dot, then select Check again.
            </p>
            <ul>
              @for (c of s.contacts; track c.key) {
                <li>
                  <strong>{{ c.handle }}</strong> · {{ c.self ? 'Your account' : 'Contact' }}
                  <details>
                    <summary>Permanent account ID</summary>
                    {{ c.key }}
                  </details>
                </li>
              }
            </ul>
          }
          @if (s.pins && owners().length) {
            <h3>Where copies go</h3>
            <p>
              When Dot messages someone outside your accounts, Dot first sends you a copy in your
              own chat. If that fails, the message is not sent. Bluesky chats are not end-to-end
              encrypted.
            </p>
            @if (owners().length === 1) {
              <p>
                Copies go to <strong>{{ owners()[0]?.handle }}</strong>.
              </p>
            } @else {
              <label class="usa-label" for="copy-account"
                >Which of your accounts should receive copies?</label
              >
              <select
                class="usa-select"
                id="copy-account"
                #primary
                (change)="choice.set(primary.value)"
              >
                <option value="">Choose your account</option>
                @for (c of owners(); track c.key) {
                  <option [value]="c.key" [selected]="c.key === selected()">{{ c.handle }}</option>
                }
              </select>
            }
            @if (!s.ready || selected() !== s.primary) {
              <p>
                Only continue if you trust everyone listed above. This saves your choices without
                sending a message.
              </p>
              <button
                class="usa-button"
                type="button"
                [disabled]="!selected()"
                (click)="refresh({ pins: s.pins, primary: selected() })"
              >
                {{
                  s.ready
                    ? 'Save where copies go'
                    : s.paused
                      ? 'Approve recipients while paused'
                      : 'Allow Dot to message these accounts'
                }}
              </button>
            }
          }
          <hr />
          <details>
            <summary>Disconnect Courier account</summary>
            <p>
              This removes Dot’s saved access from Good Bot. If Bluesky still lists Good Bot under
              Settings, Privacy and security, remove it there too.
            </p>
            <button
              class="usa-button usa-button--secondary"
              type="button"
              (click)="refresh({ disconnect: true })"
            >
              Disconnect Courier account
            </button>
          </details>
        }
      </fieldset>
    }`,
})
export class CourierPage extends CourierStatus {
  protected readonly session = inject(SessionStore).session;
  protected readonly owners = computed(
    () => this.state()?.contacts.filter((c) => c.self && c.approver) ?? [],
  );
  protected readonly choice = linkedSignal(() => this.state()?.primary ?? '');
  protected readonly selected = computed(() => {
    const options = this.owners();
    if (options.length === 1) return options[0]?.key ?? '';
    const key = this.choice();
    return options.find((c) => c.key === key)?.key ?? '';
  });
  protected readonly steps = instructions;
  protected readonly explain = courierProblem;
  private readonly login = inject(BlueskyLogin);
  async connect(handle: string, moderation = false) {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.login.begin({ purpose: 'courier', handle, moderation });
    } catch (err) {
      this.error.set(feedback(err, 'Could not start bot authorization. Check the handle.'));
      this.busy.set(false);
    }
  }
}
