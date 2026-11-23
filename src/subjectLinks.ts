import { isSupabaseConfigured, supabase } from './supabase';
import { readLocal, writeLocal } from './storage';
import { describeWriteError, type WriteContext } from './dbErrors';
import { normalizeNotesUrl } from './notesLink';
import type { Subject } from './types';

// The one Notion link of each subject that has no quizzes (see linkSubjects in constants.ts). Read by everyone,
// written by admins. Kept in memory and localStorage so the button shows at once, then refreshed from Supabase.

const STORAGE_KEY = 'subject-links';

const writeContext: WriteContext = {
  failure: 'The link was not saved.',
  table: 'subject_links',
  migration: '0017_subject_links.sql',
};

let cache: Record<string, string> = {};

function clean(map: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof map !== 'object' || map === null) return out;
  for (const [subject, url] of Object.entries(map as Record<string, unknown>)) {
    const check = normalizeNotesUrl(url);
    // Re-checked on the way in, so a bad stored value can never become a link.
    if (check.ok && check.value) out[subject] = check.value;
  }
  return out;
}

function apply(map: Record<string, string>): void {
  cache = map;
  writeLocal(STORAGE_KEY, map);
}

export function initSubjectLinks(): void {
  cache = clean(readLocal<unknown>(STORAGE_KEY));
}

/** The subject's link, or '' when none is set. */
export function getSubjectLink(subject: Subject | null | undefined): string {
  return subject ? (cache[subject] ?? '') : '';
}

/** Refreshes from Supabase. Returns false (keeping the local copy) when it cannot, e.g. before migration 0017. */
export async function syncSubjectLinksFromRemote(): Promise<boolean> {
  if (!isSupabaseConfigured) return false;
  try {
    const { data, error } = await supabase.from('subject_links').select('subject, url');
    if (error || !Array.isArray(data)) return false;
    const map: Record<string, string> = {};
    for (const row of data as Array<{ subject: string; url: string }>) map[row.subject] = row.url;
    apply(clean(map));
    return true;
  } catch {
    return false;
  }
}

/** Saves (or, when blank, removes) a subject's link. Throws a readable Error when Supabase refuses. */
export async function saveSubjectLink(subject: Subject, input: string): Promise<string> {
  const check = normalizeNotesUrl(input);
  if (!check.ok) throw new Error(`${writeContext.failure} ${check.error}`);
  if (check.value) {
    const { error } = await supabase
      .from('subject_links')
      .upsert({ subject, url: check.value, updated_at: new Date().toISOString() }, { onConflict: 'subject' });
    if (error) throw new Error(`${writeContext.failure} ${describeWriteError(error, writeContext)}`);
  } else {
    const { error } = await supabase.from('subject_links').delete().eq('subject', subject);
    if (error) throw new Error(`${writeContext.failure} ${describeWriteError(error, writeContext)}`);
    // Row-level security turns a refused delete into "0 rows", so confirm it is really gone.
    const left = await supabase.from('subject_links').select('subject').eq('subject', subject);
    if (Array.isArray(left.data) && left.data.length > 0) {
      throw new Error(`${writeContext.failure} Supabase refused the change. Sign out and sign back in as an admin.`);
    }
  }
  const next = { ...cache };
  if (check.value) next[subject] = check.value;
  else delete next[subject];
  apply(next);
  return check.value;
}
