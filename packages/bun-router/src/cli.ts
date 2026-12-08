import process from 'node:process'
import { createCLI } from './cli/index'

export { createCLI }

// Only parse argv when invoked directly as a CLI entrypoint
if (import.meta.main) {
  const cli = createCLI()
  Promise.resolve(cli.parse()).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
