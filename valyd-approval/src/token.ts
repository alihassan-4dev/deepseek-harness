/**
 * Read and sanity-check the user's Valyd OAuth access token.
 *
 * These checks only catch obvious mistakes early (wrong token, expired, wrong
 * audience, missing scope). Valyd itself verifies the RS256 signature on every
 * call, so nothing here grants trust. The token is never logged or returned
 * in an error message.
 */
export const VALYD_ISSUER = 'https://idp.valyd.work'
export const VALYD_RESOURCE = 'https://mcp.valyd.work'

export function checkToken(raw: string | undefined): string {
  const token = raw?.trim()
  if (!token) throw new Error('no Valyd token: set the configured environment variable to a user OAuth access token')
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('the Valyd token is not a JWT access token')
  let claims: Record<string, unknown>
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    throw new Error('the Valyd token payload is unreadable')
  }
  const scopes = typeof claims['scope'] === 'string' ? claims['scope'].split(' ') : []
  const exp = claims['exp']
  if (claims['iss'] !== VALYD_ISSUER || claims['aud'] !== VALYD_RESOURCE || !scopes.includes('mcp')) {
    throw new Error('the Valyd token has the wrong issuer, audience, or no mcp scope')
  }
  if (typeof exp !== 'number' || exp <= Date.now() / 1000 + 5) {
    throw new Error('the Valyd token has expired: sign in to Valyd again')
  }
  return token
}
