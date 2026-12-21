/**
 * The one place the cloud reaches into the shared contract. Relative paths because
 * @meatfirewall/shared is not yet listed in cloud/package.json (see docs/reports/6A.md).
 */
export { AppError, type ErrorCode } from "../../packages/shared/src/errors.ts"
export { agentKind, brief, chatMessage, verdict } from "../../packages/shared/src/domain.ts"
