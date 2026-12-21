import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MEATFIREWALL_HOME = mkdtempSync(join(tmpdir(), "mf-5a-"))
