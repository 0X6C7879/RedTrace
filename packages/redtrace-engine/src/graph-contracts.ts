import { Type } from 'typebox'

export const parkResumeWhenSchema = Type.Array(Type.Union(['platform_progress','instance_changed','new_fact','other_tasks_terminal','manual'].map(v => Type.Literal(v))), { minItems: 1, uniqueItems: true })

const text = Type.String({ minLength: 1, pattern: '\\S' })
const mode = Type.Optional(Type.Union([Type.Literal('amend'), Type.Literal('replace')]))
const version = Type.Optional(Type.Integer({ minimum: 1 }))
export const stepUpdateSchema = Type.Object({
  description: Type.Optional(text), sourceIds: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true })),
  goalId: Type.Optional(text), priority: Type.Optional(Type.Integer()),
  status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('cancelled')])),
  executionProfile: Type.Optional(Type.Union([Type.Literal('direct'), Type.Literal('isolated')])),
  expectedVersion: version, mode,
})
export const goalUpdateSchema = Type.Object({ description: Type.Optional(text),
  status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('achieved'), Type.Literal('cancelled')])),
  evidenceIds: Type.Optional(Type.Array(text, { uniqueItems: true })), expectedVersion: version, mode,
})

export const specialistSchema=Type.Object({name:Type.String({minLength:1}),responsibilities:Type.String({minLength:1}),capabilities:Type.Array(Type.String({minLength:1})),scope:Type.String({minLength:1})},{additionalProperties:false})
