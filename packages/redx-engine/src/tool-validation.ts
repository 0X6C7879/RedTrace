import { Check, Errors } from 'typebox/value'
import { HttpError } from './types.ts'

export function validateToolArguments(name: string, parameters: any, args: any): void {
  if (Check(parameters, args)) return
  const errors = [...Errors(parameters, args)].map(error => ({ path: error.instancePath, message: error.message }))
  throw new HttpError(422, 'Invalid tool arguments for ' + name + '; required: ' + (parameters.required ?? []).join(',') + '; allowed: ' + Object.keys(parameters.properties ?? {}).join(',') + '; ' + JSON.stringify(errors))
}
