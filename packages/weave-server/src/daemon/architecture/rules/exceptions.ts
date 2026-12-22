import type { ArchitectureException } from '@weavecode/core';
import { matchesAnyGlob } from '../knowledge/glob.js';

export interface ExceptionSubject {
  ruleId: string;
  files?: string[];
  modules?: string[];
  symbols?: string[];
  subjectRef?: string;
}

export function isExceptionActive(exception: ArchitectureException, now: number | Date = Date.now()): boolean {
  if (exception.status !== 'approved' || exception.revokedAt !== null) return false;
  if (exception.expiresAt === null) return true;
  const expiry = Date.parse(exception.expiresAt);
  return Number.isFinite(expiry) && expiry > (now instanceof Date ? now.getTime() : now);
}

export function exceptionMatches(exception: ArchitectureException, subject: ExceptionSubject): boolean {
  if (exception.ruleId !== subject.ruleId) return false;
  const scope = exception.scope;
  const filesMatch = (scope.files?.length ?? 0) > 0 && (subject.files ?? []).some((f) => matchesAnyGlob(f, scope.files));
  const modulesMatch =
    (scope.modules?.length ?? 0) > 0 &&
    (subject.modules ?? []).some((m) => scope.modules!.includes(m));
  const symbols = new Set<string>(subject.symbols ?? []);
  if (subject.subjectRef) symbols.add(subject.subjectRef);
  const symbolsMatch =
    (scope.symbols?.length ?? 0) > 0 && [...symbols].some((s) => scope.symbols!.includes(s));
  return filesMatch || modulesMatch || symbolsMatch;
}

export function findActiveException(
  exceptions: readonly ArchitectureException[],
  subject: ExceptionSubject,
  now: number | Date = Date.now(),
): ArchitectureException | null {
  return exceptions.find((e) => isExceptionActive(e, now) && exceptionMatches(e, subject)) ?? null;
}
