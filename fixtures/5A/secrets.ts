/** Obviously fake credentials, assembled at run time so no scanner mistakes this file for a leak. */
const j = (...parts: string[]) => parts.join("")

export const FAKE = {
  github: j("gh", "p_", "FAKEfake0000FAKEfake0000FAKEfake0000"),
  githubPat: j("github", "_pat_", "FAKE0000FAKE0000FAKE0000_FAKEfake"),
  anthropic: j("sk", "-ant-", "api03-FAKEfakeFAKEfake0000"),
  openai: j("sk", "-proj-", "FAKEfakeFAKEfake00001111"),
  aws: j("AK", "IA", "FAKEFAKEFAKE0000"),
  google: j("AI", "za", "FAKEfakeFAKEfakeFAKEfakeFAKEfake000"),
  slack: j("xo", "xb-", "000000000000-FAKEfakeFAKE"),
  stripe: j("sk", "_live_", "FAKEfakeFAKE0000"),
  jwt: j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiJmYWtlLXVzZXIifQ", ".", "FAKEsignatureFAKEsignature"),
  postgres: j("postgres", "://admin:", "FakePassw0rd!", "@db.example.invalid:5432/app"),
  password: j("Fake", "-Hunter2", "-Value"),
  random: j("q7Zp2Lm9", "Xv4Kd8Rt1", "Wb6Ns3Hy5Jc0"),
  privateKey: j("-----BEGIN ", "RSA PRIVATE KEY-----\n", "RkFLRUZBS0VGQUtFRkFLRUZBS0U=\n", "-----END ", "RSA PRIVATE KEY-----"),
}
