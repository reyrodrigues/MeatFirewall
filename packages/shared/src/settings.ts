import { z } from "zod"
import { modelRef } from "./domain.ts"

export const settings = z.object({
  reviewerModel: modelRef.nullable().default(null),
  /** Answers questions. Null is the reviewer model; another one is for a reviewer that only writes briefs. */
  chatModel: modelRef.nullable().default(null),
  prereview: z
    .object({
      auto: z.boolean().default(true),
      concurrency: z.number().int().min(1).max(8).default(3),
      /** Includes reasoning tokens. */
      maxBriefTokens: z.number().int().min(2000).max(128000).default(16000),
    })
    .prefault({}),
  chat: z.object({ maxTokens: z.number().int().min(2000).max(128000).default(16000) }).prefault({}),
  autopilot: z
    .object({
      enabled: z.boolean().default(true),
      baseSeconds: z.number().default(30),
      perLineSeconds: z.number().default(0.15),
      lineThreshold: z.number().default(60),
      maxSeconds: z.number().default(300),
      chunkMinSeconds: z.number().default(20),
      chunkMaxSeconds: z.number().default(900),
    })
    .prefault({}),
  /** Listen for spoken commands whenever the window is in front. */
  voice: z
    .object({
      handsFree: z.boolean().default(true),
      /** Null follows the system's choice. The name is kept to show while it is not connected. */
      microphone: z.object({ id: z.string(), name: z.string() }).nullable().default(null),
    })
    .prefault({}),
  /** Keys without a modifier, such as j and k in the diff. */
  keyboard: z.object({ letters: z.boolean().default(true) }).prefault({}),
  lowTouchPatterns: z.array(z.string()).default([]),
  notifications: z.object({ capture: z.boolean().default(true), briefsDone: z.boolean().default(false) }).prefault({}),
  /** Overrides for tool paths found automatically. */
  toolPaths: z
    .object({
      gh: z.string().optional(),
      glab: z.string().optional(),
      git: z.string().optional(),
      opencode: z.string().optional(),
      agy: z.string().optional(),
      claude: z.string().optional(),
      codex: z.string().optional(),
    })
    .prefault({}),
  general: z
    .object({ launchAtLogin: z.boolean().default(false), menuBar: z.boolean().default(true), autoUpdate: z.boolean().default(true) })
    .prefault({}),
  onboarded: z.boolean().default(false),
  /** Has seen the list of pull requests and how a review works. Until then the window opens there, not on a pull request. */
  introduced: z.boolean().default(false),
})
export type Settings = z.infer<typeof settings>
export const defaultSettings = (): Settings => settings.parse({})
