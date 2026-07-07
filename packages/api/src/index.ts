import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { createBetterAuthPort } from './auth/better-auth.js'
import { loadConfig } from './config.js'
import { ConsoleRegistry } from './console/registry.js'
import { DockerUserRuntimeProvider } from './runtime/docker-provider.js'

const config = loadConfig()
const auth = await createBetterAuthPort(config)

const app = createApp({
  config,
  auth,
  userRuntimeProvider: new DockerUserRuntimeProvider({
    image: config.userRuntimeImage,
    runtimePort: config.userRuntimePort,
    networkName: config.userRuntimeNetwork,
  }),
  consoleRegistry: new ConsoleRegistry(process.env.CONSOLE_DATABASE_PATH || '.data/console.sqlite'),
})

serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(`API listening at http://${info.address}:${info.port}`)
  },
)
