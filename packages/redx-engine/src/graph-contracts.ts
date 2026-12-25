import { Type } from 'typebox'

export const parkResumeWhenSchema = Type.Array(Type.Union(['platform_progress','instance_changed','new_fact','other_tasks_terminal','no_unstarted_tasks','manual'].map(v => Type.Literal(v))), { minItems: 1, uniqueItems: true })
