import { createCLI } from './cli/index'

export { createCLI }

// Only parse argv when invoked directly as a CLI entrypoint
if (import.meta.main) {
  const cli = createCLI()
  cli.parse()
}
