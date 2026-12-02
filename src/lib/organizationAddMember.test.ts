import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findUserByMemberIdentifier,
  parseMemberIdentifier,
  type MemberLookupClient,
} from './organizationMember';

test('parseMemberIdentifier parses valid email and rejects malformed email', () => {
  const valid = parseMemberIdentifier('  Budi.Santoso@Example.COM  ');
  assert.deepEqual(valid, { ok: true, kind: 'email', value: 'Budi.Santoso@Example.COM' });

  const invalid = parseMemberIdentifier('budi@');
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.message, 'Format email tidak valid');
  }
});

test('parseMemberIdentifier parses plain and @-prefixed usernames in lowercase', () => {
  const plain = parseMemberIdentifier('  Budi_Purrific.1  ');
  assert.deepEqual(plain, { ok: true, kind: 'username', value: 'budi_purrific.1' });

  const withAt = parseMemberIdentifier('  @Dewi.Backend  ');
  assert.deepEqual(withAt, { ok: true, kind: 'username', value: 'dewi.backend' });
});

test('parseMemberIdentifier rejects empty input and invalid usernames', () => {
  const empty = parseMemberIdentifier('   ');
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.message, 'Email atau username wajib diisi');
  }

  const atOnly = parseMemberIdentifier('@');
  assert.equal(atOnly.ok, false);

  const tooShort = parseMemberIdentifier('@ab');
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) {
    assert.equal(tooShort.message, 'Username harus 3–30 karakter (huruf kecil, angka, titik, atau underscore)');
  }

  const exact30 = parseMemberIdentifier(`@${'a'.repeat(30)}`);
  assert.deepEqual(exact30, { ok: true, kind: 'username', value: 'a'.repeat(30) });

  const tooLong = parseMemberIdentifier('a'.repeat(31));
  assert.equal(tooLong.ok, false);

  const invalidChars = parseMemberIdentifier('budi santoso');
  assert.equal(invalidChars.ok, false);

  const atPrefixedEmailLike = parseMemberIdentifier('@budi@example.com');
  assert.equal(atPrefixedEmailLike.ok, false);
});

test('findUserByMemberIdentifier dispatches email insensitive lookup and username lookup', async () => {
  let seenEmailArgs: unknown = null;
  let seenUsernameArgs: unknown = null;

  interface FakeUser {
    id: string;
    email: string;
    username: string | null;
  }

  const fakeClient: MemberLookupClient<FakeUser> = {
    user: {
      async findFirst(args) {
        seenEmailArgs = args;
        return { id: 'u-email', email: 'budi@example.com', username: null };
      },
      async findUnique(args) {
        seenUsernameArgs = args;
        return { id: 'u-user', email: 'budi.dev@example.com', username: 'budi.dev' };
      },
    },
  };

  const byEmail = await findUserByMemberIdentifier('Budi@Example.com', fakeClient);
  assert.equal(byEmail.ok, true);
  if (byEmail.ok) {
    assert.equal(byEmail.kind, 'email');
    assert.equal(byEmail.user?.id, 'u-email');
  }
  assert.deepEqual(seenEmailArgs, {
    where: { email: { equals: 'Budi@Example.com', mode: 'insensitive' } },
  });

  const byUsername = await findUserByMemberIdentifier('@Budi.Dev', fakeClient);
  assert.equal(byUsername.ok, true);
  if (byUsername.ok) {
    assert.equal(byUsername.kind, 'username');
    assert.equal(byUsername.user?.id, 'u-user');
  }
  assert.deepEqual(seenUsernameArgs, {
    where: { username: 'budi.dev' },
  });
});

test('findUserByMemberIdentifier returns validation error without querying and handles missing user', async () => {
  let queryCalled = false;

  const fakeClient: MemberLookupClient<{ id: string }> = {
    user: {
      async findFirst() {
        queryCalled = true;
        return null;
      },
      async findUnique() {
        queryCalled = true;
        return null;
      },
    },
  };

  const invalidResult = await findUserByMemberIdentifier('  ', fakeClient);
  assert.deepEqual(invalidResult, { ok: false, message: 'Email atau username wajib diisi' });
  assert.equal(queryCalled, false);

  const missingUser = await findUserByMemberIdentifier('@missing.user', fakeClient);
  assert.deepEqual(missingUser, { ok: true, kind: 'username', user: null });
  assert.equal(queryCalled, true);
});
