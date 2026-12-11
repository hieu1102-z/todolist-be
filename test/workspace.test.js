const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { doc, getDoc, setDoc } = require('firebase/firestore');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { workspace, requireRole, revision, defaultCategoryId } = require('../src/workspace');
const { backfillCategorySharing } = require('../src/backfill-category-sharing');

test('authorization and optimistic revision reject stale or unauthorized changes', () => {
  assert.throws(() => requireRole({ status: 'ACTIVE', role: 'EDITOR' }, ['OWNER']), { code: 'permission-denied' });
  assert.throws(() => requireRole({ status: 'REMOVED', role: 'OWNER' }), { code: 'permission-denied' });
  assert.throws(() => revision({ revision: 7 }, 6), error => error.details.business_code === 'REVISION_CONFLICT');
});

test('unverified sharing is blocked before recipient, invitation and operation lookups', async () => {
  const service = workspace({ collection: () => undefined });
  const actor = { uid: 'unverified', token: {}, lookupEmail: () => assert.fail('recipient lookup') };
  const commands = ['INBOX', 'SENT', 'INVITE', 'ACCEPT', 'DECLINE', 'CANCEL', 'LEAVE', 'REMOVE_MEMBER', 'ROLE']
    .map(kind => ({ kind }));
  commands.push({ kind: 'CREATE', entity_type: 'PARTICIPANT' }, { kind: 'WITHDRAW', entity_type: 'PARTICIPANT' });
  for (const command of commands) {
    await assert.rejects(service.call(actor, { expected_uid: actor.uid, email_verified: true, ...command }), {
      code: 'failed-precondition', details: { business_code: 'EMAIL_NOT_VERIFIED' }
    });
  }
});

if (process.env.FIRESTORE_EMULATOR_HOST) {
  const projectId = 'demo-todolist';
  const owner = 'owner-test';
  const editor = 'editor-test';
  const viewer = 'viewer-test';
  const cid = randomUUID();
  const tid = randomUUID();
  const sid = randomUUID();
  let app, db, service, environment;
  const auth = (uid, verified = true, claims = {}) => ({
    uid,
    token: { email: uid + '@example.test', email_verified: verified, name: uid, ...claims },
    lookupEmail: async email => ({ uid: email.split('@')[0] })
  });
  const call = (uid, kind, fields = {}, verified = true, claims = {}) => service.call(auth(uid, verified, claims), {
    expected_uid: uid, operation_id: randomUUID(), client_occurred_at: Date.now(), kind, category_id: cid,
    membership_revision: 1, ...fields
  });
  const task = (fields = {}) => ({ entity_type: 'TASK', entity_id: tid, task_id: tid, base_revision: 1, ...fields });
  const member = (uid) => db.doc('categories/' + cid + '/members/' + uid);
  const taskRef = () => db.doc('categories/' + cid + '/tasks/' + tid);
  const business = code => error => error.details?.business_code === code;

  before(async () => {
    environment = await initializeTestEnvironment({
      projectId, firestore: { rules: readFileSync(join(__dirname, '../firestore.rules'), 'utf8') }
    });
    await environment.clearFirestore();
    app = initializeApp({ projectId });
    db = getFirestore(app);
    service = workspace(db);
  });

  after(async () => {
    if (environment) await environment.cleanup();
    if (app) await deleteApp(app);
  });


  test('private default categories synchronize without becoming shareable', async () => {
    const uid = 'default-test';
    const other = 'other-default-test';
    const defaultId = defaultCategoryId(uid);
    const otherId = defaultCategoryId(other);
    const oldTodo = randomUUID();
    const taskId = randomUUID();
    const target = { category_id: defaultId };
    const onlyTask = { ...target, entity_type: 'TASK', task_id: taskId, entity_id: taskId };
    const op = { ...target, operation_id: randomUUID(), client_occurred_at: Date.now() };

    await call(uid, 'CREATE', { category_id: oldTodo, entity_type: 'CATEGORY', payload: { name: 'to do' } });
    await assert.rejects(call(other, 'CREATE', { ...target, entity_type: 'CATEGORY', payload: { name: 'New' } }),
      business('RESERVED_CATEGORY_ID'));
    await assert.rejects(call(other, 'ENSURE_DEFAULT_CATEGORY', target), business('INVALID_ARGUMENT'));
    const [first, second] = await Promise.all([
      call(uid, 'ENSURE_DEFAULT_CATEGORY', op), call(uid, 'ENSURE_DEFAULT_CATEGORY', target)
    ]);
    assert.deepEqual(first, second);
    assert.deepEqual(await call(uid, 'ENSURE_DEFAULT_CATEGORY', op), first);
    await call(other, 'ENSURE_DEFAULT_CATEGORY', { category_id: otherId });

    assert.deepEqual((await call(uid, 'LIST')).items, [{ id: oldTodo, role: 'OWNER' }]);
    assert.deepEqual(new Set((await call(uid, 'LIST', { include_default: true })).items.map(item => item.id)),
      new Set([defaultId, oldTodo]));
    assert.deepEqual((await call(other, 'LIST', { include_default: true })).items.map(item => item.id), [otherId]);
    assert.deepEqual((await call(other, 'LIST', { include_default: true, include_sync_metadata: true })).items,
      [{ id: otherId, role: 'OWNER', server_seq: 1 }]);
    await assert.rejects(call(other, 'SNAPSHOT', { ...target, section: 'TASK' }), business('PERMISSION_DENIED'));
    await assertFails(getDoc(doc(environment.authenticatedContext(other).firestore(), 'categories', defaultId)));
    for (const kind of ['UPDATE', 'TRASH', 'RESTORE', 'PURGE']) {
      await assert.rejects(call(uid, kind, { ...target, entity_type: 'CATEGORY', base_revision: 1 }),
        business('DEFAULT_CATEGORY_PROTECTED'));
    }
    await assert.rejects(call(uid, 'INVITE', { ...target, invitation_id: randomUUID(), role: 'EDITOR',
      email: other + '@example.test' }), business('DEFAULT_CATEGORY_PROTECTED'));

    const created = await call(uid, 'CREATE', { ...onlyTask, base_revision: 0, payload: { title: 'Draft' } });
    await call(uid, 'UPDATE', { ...onlyTask, base_revision: created.revision, payload: { title: 'Updated' } });
    assert.equal((await call(uid, 'SNAPSHOT', { ...target, section: 'TASK' })).rows[0].title, 'Updated');
    const trashed = await call(uid, 'TRASH', { ...onlyTask, base_revision: created.revision + 1 });
    await call(uid, 'RESTORE', { ...onlyTask, base_revision: trashed.revision });

    const occupiedUid = 'occupied-default-test';
    const occupiedId = defaultCategoryId(occupiedUid);
    const occupied = db.doc('categories/' + occupiedId);
    await occupied.set({ id: occupiedId, owner_uid: other, name: 'Existing', name_key: 'existing' });
    await assert.rejects(call(occupiedUid, 'ENSURE_DEFAULT_CATEGORY', { category_id: occupiedId }), business('OBJECT_ID_REUSED'));
    assert.equal((await occupied.get()).data().name, 'Existing');
  });

  test('category appearance is available in snapshots and survives legacy renames', async () => {
    const uid = 'category-style-test';
    const categoryId = randomUUID();
    const target = { category_id: categoryId, entity_type: 'CATEGORY' };
    const snapshot = async () => (await call(uid, 'SNAPSHOT', { ...target, section: 'MEMBER' })).category;

    await assert.rejects(call(uid, 'CREATE', { ...target, payload: { name: 'Styled', icon: 'invalid' } }),
      business('INVALID_ARGUMENT'));
    await assert.rejects(call(uid, 'CREATE', { ...target, payload: { name: 'Styled', color: ['#4F6BED'] } }),
      business('INVALID_ARGUMENT'));
    const created = await call(uid, 'CREATE', { ...target, payload: { name: 'Styled', icon: 'book', color: '#4F6BED' } });
    assert.equal((await snapshot()).icon, 'book');
    assert.equal((await snapshot()).color, '#4F6BED');

    const renamed = await call(uid, 'UPDATE', { ...target, base_revision: created.revision, payload: { name: 'Renamed' } });
    assert.equal((await snapshot()).icon, 'book');
    assert.equal((await snapshot()).color, '#4F6BED');
    await call(uid, 'UPDATE', { ...target, base_revision: renamed.revision, payload: { icon: null } });
    assert.equal((await snapshot()).icon, null);

    const legacy = randomUUID();
    await call(uid, 'CREATE', { ...target, category_id: legacy, payload: { name: 'Legacy' } });
    const category = (await call(uid, 'SNAPSHOT', { category_id: legacy, section: 'MEMBER' })).category;
    assert.equal(category.icon, undefined);
    assert.equal(category.color, null);
  });

  test('unverified owners, editors and viewers retain membership while access to shared content is blocked', async () => {
    const sharer = 'verification-owner';
    const editors = ['verification-editor', 'verification-viewer'];
    const categoryId = randomUUID();
    const privateId = defaultCategoryId(sharer);
    const taskId = randomUUID();
    const category = { category_id: categoryId };
    const task = { ...category, entity_type: 'TASK', task_id: taskId, entity_id: taskId, base_revision: 0,
      operation_id: randomUUID(), client_occurred_at: Date.now(), payload: { title: 'Shared content' } };
    const catRef = db.doc('categories/' + categoryId);
    const getCategory = (uid, verified, id = categoryId) => getDoc(doc(
      environment.authenticatedContext(uid, verified == null ? {} : { email_verified: verified }).firestore(),
      'categories', id));
    const locked = error => error.code === 'failed-precondition' && error.details?.category_locked === true &&
      error.details.business_code === 'EMAIL_NOT_VERIFIED';

    await call(sharer, 'ENSURE_DEFAULT_CATEGORY', { category_id: privateId }, false);
    await call(sharer, 'CREATE', { ...category, entity_type: 'CATEGORY', payload: { name: 'Verification gate' } }, false);
    const created = await call(sharer, 'CREATE', task, false);
    const invitations = [randomUUID(), randomUUID()];
    await Promise.all(editors.map((uid, i) => call(sharer, 'INVITE', { ...category, invitation_id: invitations[i],
      email: uid + '@example.test', role: i === 0 ? 'EDITOR' : 'VIEWER' })));
    assert.equal((await catRef.get()).data().is_shared, false);
    assert.equal((await call(sharer, 'SNAPSHOT', { ...category, section: 'TASK' }, false)).rows[0].title, 'Shared content');
    await assertSucceeds(getCategory(sharer, false));

    const acceptOperations = [randomUUID(), randomUUID()];
    await Promise.all(editors.map((uid, i) => call(uid, 'ACCEPT', { ...category, invitation_id: invitations[i],
      base_revision: 1, operation_id: acceptOperations[i] })));
    assert.equal((await catRef.get()).data().is_shared, true);
    assert.ok(acceptOperations.includes((await db.doc('accountSignals/' + sharer).get()).data().operation_id));

    for (const uid of [sharer, ...editors]) {
      const visible = (await call(uid, 'LIST', { include_locked: true, include_default: true, include_sync_metadata: true }, false)).items;
      assert.deepEqual(visible.find(item => item.id === categoryId), { id: categoryId, access: 'EMAIL_NOT_VERIFIED' });
      assert.ok((await call(uid, 'LIST', {}, false)).items.every(item => item.id !== categoryId));
      for (const section of ['MEMBER', 'TASK', 'SUBTASK', 'PARTICIPANT', 'REMINDER']) {
        await assert.rejects(call(uid, 'SNAPSHOT', { ...category, section }, false), locked);
      }
      await assert.rejects(call(uid, 'CREATE', { ...task, operation_id: randomUUID() }, false), locked);
      await assertFails(getCategory(uid, false));
      await assertFails(getCategory(uid));
      await assertSucceeds(getCategory(uid, true));
      assert.equal((await call(uid, 'SNAPSHOT', { ...category, section: 'TASK' })).rows[0].title, 'Shared content');
    }
    await assert.rejects(call('verification-outsider', 'SNAPSHOT', { ...category, section: 'TASK' }, false), business('PERMISSION_DENIED'));
    await assert.rejects(call(sharer, 'CREATE', task, false), locked);
    assert.deepEqual(await call(sharer, 'CREATE', task), created);
    await assertSucceeds(getCategory(sharer, false, privateId));
    const privateTaskId = randomUUID();
    const privateTask = { ...task, category_id: privateId, operation_id: randomUUID(),
      task_id: privateTaskId, entity_id: privateTaskId };
    assert.equal((await call(sharer, 'CREATE', privateTask, false)).revision, 1);

    await call(editors[0], 'LEAVE', category);
    assert.equal((await catRef.get()).data().is_shared, true);
    for (const job of (await db.collection('cleanupJobs').where('category_id', '==', categoryId).get()).docs) {
      await service.cleanup(job.id);
    }
    const removeOperation = randomUUID();
    await call(sharer, 'REMOVE_MEMBER', { ...category, target_uid: editors[1], base_revision: 1, operation_id: removeOperation });
    assert.equal((await catRef.get()).data().is_shared, false);
    assert.equal((await db.doc('accountSignals/' + sharer).get()).data().operation_id, removeOperation);
    await assertSucceeds(getCategory(sharer, false));
    assert.equal((await call(sharer, 'SNAPSHOT', { ...category, section: 'TASK' }, false)).rows[0].title, 'Shared content');
    assert.deepEqual(await call(sharer, 'CREATE', task, false), created);
    for (const job of (await db.collection('cleanupJobs').where('category_id', '==', categoryId).get()).docs) {
      await service.cleanup(job.id);
    }
  });

  test('legacy category backfill preserves access and is safe to repeat', async () => {
    const uid = 'legacy-shared-owner';
    const joiner = 'legacy-shared-member';
    const privateId = randomUUID();
    const sharedId = randomUUID();
    const inviteId = randomUUID();
    const unverifiedDb = environment.authenticatedContext(uid, { email_verified: false }).firestore();
    await call(uid, 'CREATE', { category_id: privateId, entity_type: 'CATEGORY', payload: { name: 'Legacy personal' } });
    await call(uid, 'CREATE', { category_id: sharedId, entity_type: 'CATEGORY', payload: { name: 'Legacy shared' } });
    await call(uid, 'INVITE', { category_id: sharedId, invitation_id: inviteId, email: joiner + '@example.test', role: 'EDITOR' });
    await call(joiner, 'ACCEPT', { category_id: sharedId, invitation_id: inviteId, base_revision: 1 });
    for (const categoryId of [privateId, sharedId]) {
      await db.doc('categories/' + categoryId).update({ is_shared: FieldValue.delete() });
      await assertFails(getDoc(doc(unverifiedDb, 'categories', categoryId)));
    }
    const items = (await call(uid, 'LIST', { include_locked: true }, false)).items;
    assert.ok(items.some(item => item.id === privateId && item.role === 'OWNER'));
    assert.deepEqual(items.find(item => item.id === sharedId), { id: sharedId, access: 'EMAIL_NOT_VERIFIED' });
    assert.ok(await backfillCategorySharing(db) >= 2);
    assert.equal(await backfillCategorySharing(db), 0);
    await assertSucceeds(getDoc(doc(unverifiedDb, 'categories', privateId)));
    await assertFails(getDoc(doc(unverifiedDb, 'categories', sharedId)));
  });

  test('opt-in LIST and consistent snapshots paginate beyond 50 items', async () => {
    const uid = 'pagination-test';
    const ids = Array.from({ length: 53 }, () => randomUUID()).sort();
    const categoryId = ids[0];
    const batch = db.batch();
    for (const id of ids) {
      const category = db.doc('categories/' + id);
      batch.set(category, { id, owner_uid: uid, name: 'Page ' + id, server_seq: 7 });
      batch.set(category.collection('members').doc(uid), { user_uid: uid, role: 'OWNER', status: 'ACTIVE' });
    }
    const taskIds = Array.from({ length: 53 }, () => randomUUID()).sort();
    for (const id of taskIds) {
      batch.set(db.doc('categories/' + categoryId + '/tasks/' + id), { id, category_id: categoryId, created_by_uid: uid });
    }
    await batch.commit();

    const list = { include_sync_metadata: true };
    const first = await call(uid, 'LIST', list);
    assert.equal(first.items.length, 50);
    const last = await call(uid, 'LIST', { ...list, cursor: first.next });
    assert.deepEqual([...first.items, ...last.items], ids.map(id => ({ id, role: 'OWNER', server_seq: 7 })));
    assert.equal(last.next, null);

    const scope = { category_id: categoryId, section: 'TASK' };
    const snapshot = await call(uid, 'SNAPSHOT', scope);
    assert.equal(snapshot.rows.length, 50);
    assert.equal(snapshot.seq, 7);
    const next = await call(uid, 'SNAPSHOT', { ...scope, seq: snapshot.seq, cursor: snapshot.next });
    assert.deepEqual([...snapshot.rows, ...next.rows].map(row => row.id), taskIds);
    assert.equal(next.next, null);
    const created = randomUUID();
    await call(uid, 'CREATE', {
      ...scope, entity_type: 'TASK', entity_id: created, task_id: created, base_revision: 0, payload: { title: 'Changed page' }
    });
    await assert.rejects(call(uid, 'SNAPSHOT', { ...scope, seq: snapshot.seq, cursor: snapshot.next }),
      business('SNAPSHOT_CHANGED'));
  });

  test('a recipient receives a new invitation after declining the first', async () => {
    const invitee = 'reinvite-test';
    const categoryId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const firstOperation = randomUUID();
    const secondOperation = randomUUID();
    const category = { category_id: categoryId };
    const invite = { ...category, role: 'EDITOR', email: invitee + '@example.test' };
    const inviteeDb = environment.authenticatedContext(invitee).firestore();
    const signal = doc(inviteeDb, 'accountSignals', invitee);
    const inbox = async () => Object.fromEntries((await call(invitee, 'INBOX')).items.map(row => [row.id, row.status]));

    await call(owner, 'CREATE', { ...category, entity_type: 'CATEGORY', payload: { name: 'Reinvite test' } });
    await call(owner, 'INVITE', { ...invite, invitation_id: first, operation_id: firstOperation });
    assert.deepEqual(await inbox(), { [first]: 'PENDING' });
    assert.equal((await getDoc(signal)).data().operation_id, firstOperation);

    await call(invitee, 'DECLINE', { ...category, invitation_id: first, base_revision: 1 });
    assert.deepEqual(await inbox(), { [first]: 'REJECTED' });

    await call(owner, 'INVITE', { ...invite, invitation_id: second, operation_id: secondOperation });
    assert.equal((await getDoc(signal)).data().operation_id, secondOperation);
    assert.deepEqual(await inbox(), { [first]: 'REJECTED', [second]: 'PENDING' });
    await assert.rejects(call(owner, 'INVITE', { ...invite, invitation_id: randomUUID() }),
      business('INVITATION_ALREADY_PENDING'));

    await call(invitee, 'ACCEPT', { ...category, invitation_id: second, base_revision: 1 });
    assert.deepEqual(await inbox(), { [first]: 'REJECTED', [second]: 'ACCEPTED' });
    assert.deepEqual((await call(invitee, 'LIST')).items, [{ id: categoryId, role: 'EDITOR' }]);
  });

  test('accepting an invitation publishes the verified profile with the active membership', async () => {
    const invitee = 'first-profile-invitee';
    const other = 'wrong-profile-invitee';
    const categoryId = randomUUID();
    const category = { category_id: categoryId };
    const invitationId = randomUUID();
    const email = invitee + '@example.test';
    const displayName = 'Nguyễn An';
    const photoUrl = 'https://example.test/profile.jpg';
    const claims = { name: displayName, picture: photoUrl };
    const accept = { ...category, invitation_id: invitationId, base_revision: 1 };
    const memberSnapshot = { ...category, section: 'MEMBER' };
    const profileRef = db.collection('users').doc(invitee);

    await call(owner, 'CREATE', { ...category, entity_type: 'CATEGORY', payload: { name: 'Verified profiles' } });
    await call(owner, 'INVITE', { ...category, invitation_id: invitationId, role: 'EDITOR', email });
    await assert.rejects(call(invitee, 'INBOX', {}, false), business('EMAIL_NOT_VERIFIED'));
    await assert.rejects(service.call(null, { kind: 'ACCEPT', ...accept }), business('UNAUTHENTICATED'));
    await assert.rejects(call(invitee, 'ACCEPT', accept, false, claims), business('EMAIL_NOT_VERIFIED'));
    await assert.rejects(call(other, 'ACCEPT', accept), business('INVITATION_EMAIL_MISMATCH'));
    await assert.rejects(call(invitee, 'ACCEPT', { ...accept, invitation_id: randomUUID() }, true, claims),
      business('NOT_FOUND'));
    await assert.rejects(call(invitee, 'ACCEPT', { ...accept, base_revision: 2 }, true, claims),
      business('REVISION_CONFLICT'));
    assert.deepEqual((await call(invitee, 'LIST', {}, false)).items, []);
    await assert.rejects(call(invitee, 'SNAPSHOT', memberSnapshot, false), business('PERMISSION_DENIED'));
    assert.equal((await profileRef.get()).exists, false);
    assert.equal((await db.collection('users').doc(other).get()).exists, false);

    assert.equal((await call(invitee, 'INBOX')).items[0].id, invitationId);
    const acceptRequest = { ...accept, operation_id: randomUUID(), client_occurred_at: Date.now() };
    const accepted = await call(invitee, 'ACCEPT', acceptRequest, true, claims);
    assert.equal(accepted.status, 'ACCEPTED');
    for (const viewer of [owner, invitee]) {
      const snapshot = await call(viewer, 'SNAPSHOT', memberSnapshot);
      assert.equal(snapshot.seq, accepted.seq);
      const member = snapshot.rows.find(row => row.user_uid === invitee);
      assert.equal(member.status, 'ACTIVE');
      assert.equal(member.role, 'EDITOR');
      assert.deepEqual(snapshot.profiles.find(profile => profile.uid === invitee), {
        uid: invitee, full_name: displayName, avatar_url: photoUrl
      });
    }
    assert.deepEqual(await call(invitee, 'ACCEPT', acceptRequest, true, claims), accepted);
    await call(invitee, 'PROFILE', {}, true, { name: '  ' });
    const snapshot = await call(owner, 'SNAPSHOT', memberSnapshot);
    assert.equal(snapshot.profiles.find(profile => profile.uid === invitee).full_name, displayName);
  });

  test('acceptance fills an existing blank profile and keeps the fallback for a nameless member', async () => {
    const category = { category_id: randomUUID() };
    const blankProfile = 'blank-profile-invitee';
    const nameless = 'nameless-invitee';
    const displayName = 'Trần Bình';
    const memberSnapshot = { ...category, section: 'MEMBER' };
    await db.collection('users').doc(blankProfile).set({ uid: blankProfile, full_name: '', avatar_url: null });
    await call(owner, 'CREATE', { ...category, entity_type: 'CATEGORY', payload: { name: 'Existing blank profile' } });
    async function acceptAs(uid, name) {
      const invitationId = randomUUID();
      await call(owner, 'INVITE', { ...category, invitation_id: invitationId, role: 'VIEWER', email: uid + '@example.test' });
      await call(uid, 'ACCEPT', { ...category, invitation_id: invitationId, base_revision: 1 }, true, { name });
    }
    await acceptAs(blankProfile, displayName);
    for (const viewer of [owner, blankProfile]) {
      const snapshot = await call(viewer, 'SNAPSHOT', memberSnapshot);
      assert.equal(snapshot.profiles.find(profile => profile.uid === blankProfile).full_name, displayName);
    }
    await call(blankProfile, 'PROFILE', {}, true, { name: '' });
    await acceptAs(nameless, undefined);
    const snapshot = await call(owner, 'SNAPSHOT', memberSnapshot);
    const names = Object.fromEntries(snapshot.profiles.map(profile => [profile.uid, profile.full_name]));
    assert.equal(names[blankProfile], displayName);
    assert.equal(names[nameless], 'Thành viên');
  });

  test('sharing, rules, revisions, trash and resumable cleanup on Firestore', async () => {
    await call(owner, 'PROFILE');
    await call(editor, 'PROFILE');
    await call(viewer, 'PROFILE');
    const create = { entity_type: 'CATEGORY', payload: { name: 'Học tập' } };
    await call(owner, 'CREATE', create);
    const creatorOperation = randomUUID();
    const payload = task({ base_revision: 0, payload: { title: 'Nộp bài', description: 'Bản gốc' }, operation_id: creatorOperation });
    // Replay sends precisely the same payload and original timestamp.
    payload.client_occurred_at = Date.now();
    const first = await call(owner, 'CREATE', payload);
    assert.deepEqual(await call(owner, 'CREATE', payload), first);
    for (const [uid, role] of [[editor, 'EDITOR'], [viewer, 'VIEWER']]) {
      const id = randomUUID();
      await call(owner, 'INVITE', { invitation_id: id, role, email: uid + '@example.test' });
      await assert.rejects(call(owner, 'INVITE', { invitation_id: randomUUID(), role, email: uid + '@example.test' }),
        business('INVITATION_ALREADY_PENDING'));
      await assert.rejects(call(uid, 'ACCEPT', { invitation_id: id, base_revision: 1 }, false),
        business('EMAIL_NOT_VERIFIED'));
      const acceptance = { invitation_id: id, base_revision: 1, operation_id: randomUUID(), client_occurred_at: Date.now() };
      await call(uid, 'ACCEPT', acceptance);
      assert.equal((await member(uid).get()).data().role, role);
    }

    const anonDb = environment.unauthenticatedContext().firestore();
    const editorDb = environment.authenticatedContext(editor, { email_verified: true }).firestore();
    const ownerDb = environment.authenticatedContext(owner, { email_verified: true }).firestore();
    assert.equal((await call(editor, 'LIST')).items[0].id, cid);
    await assertFails(getDoc(doc(anonDb, 'categories', cid)));
    await assertSucceeds(getDoc(doc(editorDb, 'categories', cid)));
    await assertFails(setDoc(doc(ownerDb, 'categories', cid, 'tasks', tid), { title: 'Bypass' }));
    await assertFails(getDoc(doc(editorDb, 'categoryInvitations', 'example')));
    await assert.rejects(call(viewer, 'UPDATE', task({ payload: { title: 'Không có quyền' } })), business('PERMISSION_DENIED'));
    await assert.rejects(call(owner, 'LIST', { expected_uid: editor }), business('ACCOUNT_CHANGED'));

    const update = await call(editor, 'UPDATE', task({ payload: { title: 'Nộp bài mới' } }));
    assert.equal(update.revision, 2);
    await assert.rejects(call(owner, 'UPDATE', task({ payload: { title: 'Bản cũ' } })), business('REVISION_CONFLICT'));
    const firstPage = await call(editor, 'SNAPSHOT', { section: 'TASK' });
    assert.equal(firstPage.rows[0].title, 'Nộp bài mới');

    const child = { entity_type: 'SUBTASK', task_id: tid, entity_id: sid, base_revision: 0, payload: { title: 'Việc con' } };
    await call(editor, 'CREATE', child);
    assert.equal((await call(viewer, 'SNAPSHOT', { section: 'SUBTASK' })).rows.length, 1);
    await assert.rejects(call(editor, 'SNAPSHOT', { section: 'SUBTASK', seq: firstPage.seq }), business('SNAPSHOT_CHANGED'));
    const activeChild = randomUUID();
    await call(editor, 'CREATE', { ...child, entity_id: activeChild });
    const subtrash = await call(editor, 'TRASH', { ...child, base_revision: 1 });
    const trashed = await call(editor, 'TRASH', task({ base_revision: 2 }));
    await assert.rejects(call(editor, 'PURGE', task({ base_revision: trashed.revision })), business('PERMISSION_DENIED'));
    assert.ok((await taskRef().get()).data().deleted_at);
    assert.equal((await call(viewer, 'SNAPSHOT', { section: 'TASK' })).rows.length, 0);
    assert.equal((await call(viewer, 'SNAPSHOT', { section: 'SUBTASK' })).rows.length, 0);
    const restored = await call(editor, 'RESTORE', task({ base_revision: trashed.revision }));
    await assert.rejects(call(editor, 'RESTORE', task({ base_revision: trashed.revision })), business('NOT_IN_TRASH'));
    assert.ok((await taskRef().collection('subtasks').doc(sid).get()).data().deleted_at);
    await assert.rejects(call(editor, 'PURGE', { ...child, base_revision: subtrash.revision, payload: null }),
      business('PERMISSION_DENIED'));

    for (const uid of [owner, editor]) {
      await call(uid, 'CREATE', task({ entity_type: 'PARTICIPANT', base_revision: 0, payload: {} }));
    }
    assert.equal((await taskRef().collection('participants').get()).size, 2);
    const leave = await call(editor, 'LEAVE');
    assert.equal(leave.pending, true);
    await assert.rejects(call(editor, 'SNAPSHOT', { section: 'TASK' }), business('PERMISSION_DENIED'));
    assert.deepEqual((await call(editor, 'LIST', { include_sync_metadata: true })).items, []);
    assert.deepEqual((await call(owner, 'SNAPSHOT', { section: 'PARTICIPANT' })).rows.map(row => row.user_uid), [owner]);
    for (const job of (await db.collection('cleanupJobs').get()).docs) await service.cleanup(job.id);
    assert.equal((await taskRef().collection('participants').get()).size, 1);
    await assertFails(getDoc(doc(editorDb, 'categories', cid)));

    // More than one cleanup page and more than the previous 200-document cap.
    const batch = db.batch();
    for (let i = 0; i < 205; i++) {
      const id = randomUUID();
      batch.set(taskRef().collection('subtasks').doc(id), { id, category_id: cid, task_id: tid });
    }
    await batch.commit();
    await call(owner, 'TRASH', task({ base_revision: restored.revision }));
    const purge = task({ base_revision: restored.revision + 1, operation_id: randomUUID(), client_occurred_at: Date.now() });
    assert.equal((await call(owner, 'PURGE', purge)).pending, true);
    for (const job of (await db.collection('cleanupJobs').get()).docs) await service.cleanup(job.id);
    assert.equal((await call(owner, 'PURGE', purge)).ok, true);
    assert.equal((await taskRef().get()).exists, false);
    await assert.rejects(call(owner, 'RESTORE', task({ base_revision: purge.base_revision })), business('NOT_FOUND'));
    await assert.rejects(call(viewer, 'RESTORE', task({ base_revision: purge.base_revision })), business('PERMISSION_DENIED'));
    assert.equal((await taskRef().collection('subtasks').get()).empty, true);
    assert.deepEqual(await call(owner, 'CREATE', payload), first);
    assert.equal((await taskRef().get()).exists, false);
  });
}
