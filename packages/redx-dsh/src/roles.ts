/** Fixed identities are disjoint; Project.mode selects the vocabulary, not a role suffix. */
export const MODE_ROLES = {
  benchmark: ['commander', 'general', 'soldier'],
  standard: ['main', 'planner', 'worker'],
} as const
/** Collapses retired role vocab to a canonical identity; the config role_version migration expands Standard mode coverage. */
export const LEGACY_ROLE_ALIASES: Record<string, FixedRole> = {commander:'commander',general:'general',soldier:'soldier',main:'main',planner:'planner',worker:'worker',reporter:'soldier',leader:'soldier',operator:'soldier'}
export type ProjectMode = keyof typeof MODE_ROLES
export type FixedRole = (typeof MODE_ROLES)[ProjectMode][number]
export const FIXED_ROLES: FixedRole[] = [...new Set([...MODE_ROLES.benchmark, ...MODE_ROLES.standard])]
export const coordinatorRole = (mode: ProjectMode): Extract<FixedRole, 'commander' | 'main'> => mode === 'benchmark' ? 'commander' : 'main'
export const plannerRole = (mode: ProjectMode): Extract<FixedRole, 'general' | 'planner'> => mode === 'benchmark' ? 'general' : 'planner'
export const executorRole = (mode: ProjectMode): Extract<FixedRole, 'soldier' | 'worker'> => mode === 'benchmark' ? 'soldier' : 'worker'
/** A GraphPlanner assignment's role, mode-agnostic (benchmark 'general', standard 'planner'); Steps never carry these. */
export const isGraphPlannerRole = (role?: string): role is 'general' | 'planner' => role === 'general' || role === 'planner'
export const isReportStep = (step?: { role?: string; reportFindingId?: string }) => step?.role === 'reporter' || !!step?.reportFindingId
export function executionRole(mode: ProjectMode, role?: string): FixedRole {
  if (!role || role === 'reporter') return executorRole(mode)
  if (!(MODE_ROLES[mode] as readonly string[]).includes(role)) throw new Error(`Invalid ${mode} role: ${role}`)
  return role as FixedRole
}
