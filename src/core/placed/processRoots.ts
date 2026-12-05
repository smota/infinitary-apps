export type ProcessGroupOwner = { owner: string; started: string };

/** Explicit ownership of processes and declared groups; no command-line guessing (folders: `workingFolders`). */
export class ProcessRoots {
  private readonly roots = new Map<number, string>();
  private readonly rootBirths = new Map<number, string>();
  private readonly rootAddedAt = new Map<number, number>();
  private readonly groups = new Map<number, ProcessGroupOwner>();
  private readonly protectedRoots = new Set<number>();

  add(pid: number, owner: string, protect = false, started?: string): () => void {
    this.roots.set(pid, owner);
    this.rootAddedAt.set(pid, Date.now());
    if (started) this.rootBirths.set(pid, started);
    else this.rootBirths.delete(pid);
    if (protect) this.protectedRoots.add(pid);
    return () => {
      if (this.roots.get(pid) !== owner) return;
      this.roots.delete(pid);
      this.rootBirths.delete(pid);
      this.rootAddedAt.delete(pid);
      this.protectedRoots.delete(pid);
    };
  }

  setStarted(pid: number, owner: string, started: string): void {
    if (this.roots.get(pid) === owner) this.rootBirths.set(pid, started);
  }

  startedOf(pid: number): string | undefined {
    return this.rootBirths.get(pid);
  }

  addedAtOf(pid: number): number | undefined {
    return this.rootAddedAt.get(pid);
  }

  protected(): ReadonlySet<number> {
    return new Set(this.protectedRoots);
  }

  read(): ReadonlyMap<number, string> {
    return new Map(this.roots);
  }

  /** A group outlives its leader; a reused leader PID in another group is not this owner. */
  addGroup(group: number, owner: string, started: string): () => void {
    const claim = { owner, started };
    this.groups.set(group, claim);
    return () => {
      if (this.groups.get(group) === claim) this.groups.delete(group);
    };
  }

  readGroups(): ReadonlyMap<number, ProcessGroupOwner> {
    return new Map(this.groups);
  }
}

/** One registry in each app process, shared by its shell jobs and Claude clients. */
export const processRoots = new ProcessRoots();
