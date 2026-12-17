import type { RoleModel } from './policy.ts'

export const routeId = (model: RoleModel) => JSON.stringify([model.provider, model.model])

/** Only opt into the built-in list for example provider routes. Never infer a second billing provider. */
export function defaultFallbacks(primary: RoleModel | null | undefined): RoleModel[] {
  if (primary?.provider !== 'example-provider') return []
  return ['example-first', 'example-second', 'example-third']
    .filter(model => model !== primary.model).map(model => ({ provider: primary.provider, model }))
}
