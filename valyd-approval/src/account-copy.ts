/** The text of the Valyd section on dsh's Plugins page (dsh-mcp-account's `McpAccountCopy`). */
export const ACCOUNT_COPY = {
  title: 'Valyd account',
  connect: 'Connect Valyd',
  activation: {
    title: 'Connect your Valyd account',
    body: 'Risky actions will ask for a face scan in your Valyd app. Sign in to Valyd once to turn this on.',
  },
  detail: {
    disconnected: 'Not connected. Risky actions are blocked until you connect Valyd.',
    waitingBrowser: 'Finish signing in to Valyd in your browser.',
    authorizing: 'Signing in to Valyd…',
    connecting: 'Connecting to Valyd…',
    connected: 'Connected. Risky actions ask for a face scan in your Valyd app.',
    rejected: 'Valyd no longer accepts this sign-in. Connect again.',
    scope: 'Valyd needs more permission (scope mcp). Connect again.',
  },
  signOut: {
    title: 'Sign out of Valyd?',
    body: 'This removes the saved Valyd sign-in from dsh. Risky actions will be blocked until you connect again.',
  },
  notice: {
    connected: 'Valyd connected.',
    signedOut: 'Signed out of Valyd.',
  },
}
