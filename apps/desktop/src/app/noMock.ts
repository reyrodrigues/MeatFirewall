/** Stands in for the mock core in production builds (see vite.config.ts). */
export function createMockCore(): never {
  throw new Error("The mock core is not part of this build.")
}
