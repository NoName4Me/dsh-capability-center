import { CoreService } from './service.js'
import { registerFindCapabilityCommand } from './lib/slash-command.js'

export const inject = ['skills', 'tools', 'pluginManager', 'llm', 'agentDefaultModel']

export async function apply(ctx, config) {
  const service = new CoreService(ctx, {
    ...config.runtime,
    archive: undefined,
    coreCheck: config.runtime.coreCheck,
    coreStatus: config.runtime.coreStatus,
  })
  await service.initialize()
  registerFindCapabilityCommand(ctx, service)
  config.runtime.setEngine(service)
  ctx.effect(() => () => service.dispose(), `dsh-cc-core: ${service.version}`)
}
