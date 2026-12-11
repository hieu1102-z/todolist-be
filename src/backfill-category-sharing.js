const { applicationDefault, initializeApp, deleteApp } = require('firebase-admin/app');
const { FieldPath, getFirestore } = require('firebase-admin/firestore');
const { hasActiveNonOwner, isDefaultCategory } = require('./workspace');

const PAGE_SIZE = 50;

async function backfillCategorySharing(db) {
  const categories = db.collection('categories').orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
  let cursor;
  let updated = 0;
  for (;;) {
    const page = await (cursor ? categories.startAfter(cursor) : categories).get();
    for (const { ref } of page.docs) {
      const changed = await db.runTransaction(async tx => {
        const category = (await tx.get(ref)).data();
        if (!category) return false;
        if (category.cleanup_job) {
          const job = (await tx.get(db.collection('cleanupJobs').doc(category.cleanup_job))).data();
          // Category purge deletes members in batches before deleting the category itself.
          if (job?.kind === 'CATEGORY') return false;
        }
        const shared = !isDefaultCategory(category) && await hasActiveNonOwner(tx, ref, category.owner_uid);
        if (category.is_shared === shared) return false;
        tx.update(ref, { is_shared: shared });
        return true;
      });
      if (changed) updated++;
    }
    if (page.size < PAGE_SIZE) return updated;
    cursor = page.docs.at(-1);
  }
}

async function main() {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is required');
  const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  if (emulator && !projectId.startsWith('demo-')) throw new Error('Use a demo project with the Firestore emulator');
  const app = initializeApp(emulator ? { projectId } : { projectId, credential: applicationDefault() });
  try {
    const updated = await backfillCategorySharing(getFirestore(app));
    console.log('category_sharing_backfilled', { projectId, updated });
  } finally {
    await deleteApp(app);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('category_sharing_backfill_failed', error.message);
    process.exitCode = 1;
  });
}

module.exports = { backfillCategorySharing };
