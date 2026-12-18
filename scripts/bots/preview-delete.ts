// Counts (never deletes) everything that `npm run bots:delete` would wipe.
//
// Run with:
//   npm run bots:preview-delete

import { readEnvFile, adminClient } from './_shared.ts'
import { snapshot, previewCounts, printCounts } from './_cleanup.ts'

async function main() {
  const env = readEnvFile()
  const admin = adminClient(env)
  const snap = await snapshot(admin)
  const counts = await previewCounts(admin, snap)
  printCounts('Notable — bots:preview-delete (READ-ONLY)', snap, counts)
  console.log('\nNothing was changed. Run `npm run bots:delete` to actually remove these rows.')
}

main().catch(err => {
  console.error('Unexpected error:', err)
  process.exit(1)
})
