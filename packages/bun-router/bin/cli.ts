#!/usr/bin/env bun
/**
 * CLI entrypoint for `@stacksjs/bun-router`.
 * Delegates to the modular CLI implementation in `src/cli/`.
 */
import process from 'node:process'
import { createCLI } from '../src/cli/index'

if (import.meta.main) {
  const cli = createCLI()
  Promise.resolve(cli.parse()).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
