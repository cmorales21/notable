// Deletes every @bots.notable.test account and every row of related data.
// Requires typing "delete bots" at the prompt — no --force flag.
//
// Run with:
//   npm run bots:delete

import { readEnvFile, adminClient, prompt } from './_shared.ts'
import { snapshot, previewCounts, printCounts, deleteAll, printDeletedCounts } from './_cleanup.ts'

async function main() {
  const env = readEnvFile()
  const admin = adminClient(env)

  const snap = await snapshot(admin)
  const counts = await previewCounts(admin, snap)
  printCounts('Notable — bots:delete (about to permanently remove the rows above)', snap, counts)
  if (!snap.userIds.length) return

  console.log('\nThis cannot be undone.')
  const ans = await prompt('Type "delete bots" to confirm: ')
  if (ans !== 'delete bots') {
    console.log('Aborted. Nothing was changed.')
    return
  }

  console.log('\nDeleting…')
  const deleted = await deleteAll(admin, snap)
  printDeletedCounts(deleted)
}

main().catch(err => {
  console.error('Unexpected error:', err)
  process.exit(1)
})
