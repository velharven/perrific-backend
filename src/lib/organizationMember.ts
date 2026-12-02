import { z } from 'zod';

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;
const emailSchema = z.string().email();

export type ParsedMemberIdentifierResult =
  { ok: true; kind: 'email' | 'username'; value: string } | { ok: false; message: string };

/** Mem-parsing input identifier anggota organisasi (email atau username dengan/tanpa awalan @). */
export function parseMemberIdentifier(raw: string): ParsedMemberIdentifierResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: 'Email atau username wajib diisi' };
  }

  // Input diawali @ selalu dianggap handle username, bukan email.
  if (!trimmed.startsWith('@') && trimmed.includes('@')) {
    const emailResult = emailSchema.safeParse(trimmed);
    if (!emailResult.success) {
      return { ok: false, message: 'Format email tidak valid' };
    }
    return { ok: true, kind: 'email', value: trimmed };
  }

  const username = (trimmed.startsWith('@') ? trimmed.slice(1) : trimmed).toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return {
      ok: false,
      message: 'Username harus 3–30 karakter (huruf kecil, angka, titik, atau underscore)',
    };
  }
  return { ok: true, kind: 'username', value: username };
}

export interface MemberLookupClient<TUser> {
  user: {
    findFirst: (args: {
      where: { email: { equals: string; mode: 'insensitive' } };
    }) => Promise<TUser | null>;
    findUnique: (args: { where: { username: string } }) => Promise<TUser | null>;
  };
}

export type MemberUserLookupResult<TUser> =
  { ok: true; kind: 'email' | 'username'; user: TUser | null } | { ok: false; message: string };

export type ParsedMemberIdentifierSuccess = Extract<ParsedMemberIdentifierResult, { ok: true }>;

/** Menjalankan query lookup user berdasarkan hasil parsing identifier yang sudah valid. */
export async function findUserByParsedIdentifier<TUser>(
  parsed: ParsedMemberIdentifierSuccess,
  client: MemberLookupClient<TUser>,
): Promise<TUser | null> {
  if (parsed.kind === 'email') {
    return client.user.findFirst({
      where: { email: { equals: parsed.value, mode: 'insensitive' } },
    });
  }
  return client.user.findUnique({ where: { username: parsed.value } });
}

/**
 * Mencari pengguna berdasarkan email (case-insensitive) atau username
 * dari satu input identifier.
 */
export async function findUserByMemberIdentifier<TUser>(
  raw: string,
  client: MemberLookupClient<TUser>,
): Promise<MemberUserLookupResult<TUser>> {
  const parsed = parseMemberIdentifier(raw);
  if (!parsed.ok) return parsed;

  const user = await findUserByParsedIdentifier(parsed, client);
  return { ok: true, kind: parsed.kind, user };
}
