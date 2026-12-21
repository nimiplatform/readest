let completedSearchSnapshot: unknown = null;

export function getCompletedSearchSnapshot<T>(): T | null {
  return completedSearchSnapshot as T | null;
}

export function setCompletedSearchSnapshot<T>(snapshot: T | null): void {
  completedSearchSnapshot = snapshot;
}

export function clearCompletedSearchSnapshot(): void {
  completedSearchSnapshot = null;
}
