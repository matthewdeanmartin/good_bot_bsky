/** Plain words for what the Worker found wrong with the courier account. */
const settings: Readonly<Record<string, string>> = {
  chat: 'In Bluesky, open Chat, then Settings, and allow new chats only from people you follow.',
};
export const instructions = (checks: string[]) =>
  checks.map((key) => settings[key] ?? 'Check the bot profile manually.');

export function courierProblem(code: string): string {
  switch (code) {
    case 'unsafe_profile':
      return 'A setting on the Courier account lets strangers reach it.';
    case 'too_many_follows':
      return 'Dot follows more than 30 accounts. Everyone it follows can receive messages, so unfollow the rest.';
    case 'wrong_courier':
      return 'Sign in as the same courier account you connected earlier. Your saved permissions have not changed.';
    case 'owned_courier':
      return 'Sign in with a dedicated bot. Choose a separate Courier account for Dot.';
    case 'invalid_courier_identity':
      return 'Bluesky returned a different account than the one you connected. Disconnect it and connect again.';
    case 'missing_follow':
      return 'At least one account you enabled under Allow messages from Dot is missing from Dot’s follow list. Follow it as Dot, or turn off that permission on Accounts. You don’t need to follow Dot back.';
    case 'blocked_account':
      return 'Dot follows one of your accounts without permission to message it. Unfollow that account as Dot, or turn on Allow messages from Dot for it on Accounts.';
    default:
      return 'Check the bot settings and follow list, then try again. Error: ' + code;
  }
}
