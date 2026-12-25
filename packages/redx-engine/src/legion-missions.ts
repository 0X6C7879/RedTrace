import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { rewriteToolNames } from '../../redx-dsh/src/tool-domains.ts'
import type { FixedRole, ProjectMode } from '../../redx-dsh/src/roles.ts'
import type { LegionRole } from './types.ts'

const native = createRequire(import.meta.url)('./native/redx_native.node') as {
  legionMission(role: string, mode: string, planning: boolean, platform: string, assets: string[]): string
}
const prompt = (name: string) => readFileSync(new URL('../prompts/'+name+'.md', import.meta.url), 'utf8').trimEnd()
const missionAssets = ['benchmark-commander','standard-main','surface-graph'].map(prompt)
export const reportWorkflowPrompt = rewriteToolNames(prompt('reporter'))
/** DSH owns the Session; native Rust owns the role mission. It names no Project or Run, so one role's prompt stays cached across them. */
export const legionMission = (role: LegionRole | FixedRole, mode: ProjectMode = 'benchmark', planning = true) => native.legionMission(role, mode, planning, process.platform, missionAssets)
