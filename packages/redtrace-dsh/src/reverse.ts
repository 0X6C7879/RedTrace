/** LeanREA is an on-demand native Skill, not a tool or analysis service. */
import path from 'node:path'
import { mount, repoRoot } from './loader.js'
import { TASK_PLUGINS } from './task-plugins.js'

export const name = 'redtrace-reverse-session'
export const inject = ['skills']

export async function apply(ctx: any): Promise<void> {
  const bin = path.join(repoRoot, 'node_modules/.bin')
  if (!(process.env.PATH ?? '').split(path.delimiter).includes(bin)) process.env.PATH = bin + path.delimiter + (process.env.PATH ?? '')
  await mount(ctx, 'vendor/deepseek-harness/packages/skill/skill-filesystem/lib/index.js', {
    providerName: 'redtrace-reverse', includeDefaultRoots: false,
    customSkillDirs: [path.join(repoRoot, TASK_PLUGINS[0].skillsDir)], watch: false,
  })
}
