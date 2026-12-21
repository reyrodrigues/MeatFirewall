/**
 * Verifies Neon Auth OAuth access tokens (the OAuth provider plugin), not session JWTs.
 * Per Neon's documentation: EdDSA, `iss` is the branch's full Auth URL, `aud` contains the
 * requested resource, `client_id` names the OAuth client, `sub` the user. All branches share
 * signing keys, so checking `iss` and `aud` is what separates them.
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey, type RemoteJWKSetOptions } from "jose"
import { HttpError, unauthorized } from "./errors.ts"

export interface TokenRules { issuer: string; audience: string; clientId: string }
export type VerifyToken = (token: string) => Promise<{ userId: string }>

/** Refetches when a token names an unknown key, which is how key rotation is picked up. */
export const remoteKeys = (issuer: string, options?: RemoteJWKSetOptions): JWTVerifyGetKey =>
  createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), options)

export function tokenVerifier(rules: TokenRules, keys: JWTVerifyGetKey): VerifyToken {
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: rules.issuer,
        audience: rules.audience,
        algorithms: ["EdDSA"],
        requiredClaims: ["sub", "exp", "iat"],
        clockTolerance: 30,
      })
      const { sub, client_id } = payload
      if (typeof sub !== "string" || !sub || sub.length > 200 || client_id !== rules.clientId) throw unauthorized()
      return { userId: sub }
    } catch (err) {
      if (err instanceof HttpError) throw err
      const bad = [
        errors.JWTExpired, errors.JWTClaimValidationFailed, errors.JWTInvalid, errors.JWSInvalid,
        errors.JWSSignatureVerificationFailed, errors.JOSEAlgNotAllowed, errors.JOSENotSupported,
        errors.JWKSNoMatchingKey, errors.JWKSMultipleMatchingKeys,
      ]
      if (bad.some((kind) => err instanceof kind)) throw unauthorized()
      // The key set could not be fetched or read: not the caller's fault.
      throw new HttpError(503, "network", "Sign-in cannot be checked right now")
    }
  }
}
