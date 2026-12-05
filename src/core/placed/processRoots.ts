export type ProcessGroupOwner = { owner: string; started: string };

/** Explicit ownership of processes and declared groups; no command-line guessing (folders: `workingFolders`). */
export class ProcessRoots {
  private readonly roots = new Map<number, string>();
  private readonly rootEntries = new Map<
    number,
    {
      owner: string;
      started?: string;
      recover?: (live: { started?: string; parent?: number; bornMs?: number }) => string | undefined;
    }
  >();
  private readonly groups = new Map<number, ProcessGroupOwner>();
  private readonly protectedRoots = new Set<number>();

  add(pid: number, owner: string, protect = false, started?: string): () => void {
    const entry = { owner, ...(started ? { started } : {}) };
    this.roots.set(pid, owner);
    this.rootEntries.set(pid, entry);
    if (protect) this.protectedRoots.add(pid);
    return () => {
      if (this.rootEntries.get(pid) !== entry) return;
      this.roots.delete(pid);
      this.rootEntries.delete(pid);
      this.protectedRoots.delete(pid);
    };
  }

  /** Binds `started` to the exact registration returned by `add`, returning a setter for async birth reads. */
  addWithBirth(
    pid: number,
    owner: string,
    protect = false,
    recover?: (live: { started?: string; parent?: number; bornMs?: number }) => string | undefined,
  ): {
    release: () => void;
    setStarted: (started: string) => void;
  } {
    const entry: {
      owner: string;
      started?: string;
      recover?: (live: { started?: string; parent?: number; bornMs?: number }) => string | undefined;
    } = { owner, ...(recover ? { recover } : {}) };
    this.roots.set(pid, owner);
    this.rootEntries.set(pid, entry);
    if (protect) this.protectedRoots.add(pid);
    return {
      release: () => {
        if (this.rootEntries.get(pid) !== entry) return;
        this.roots.delete(pid);
        this.rootEntries.delete(pid);
        this.protectedRoots.delete(pid);
      },
      setStarted: (started: string) => {
        if (this.rootEntries.get(pid) === entry) entry.started = started;
      },
    };
  }

  /** Returns the opaque registration token currently bound to `pid`. */
  entryOf(pid: number): unknown {
    return this.rootEntries.get(pid);
  }

  /** Recovers an unpinned birth for an exact `addWithBirth` registration when a prior read was unavailable. */
  recoverStarted(
    pid: number,
    live: { started?: string; parent?: number; bornMs?: number },
    expectedEntry?: unknown,
  ): string | undefined {
    const entry = this.rootEntries.get(pid);
    if (!entry || (expectedEntry !== undefined && entry !== expectedEntry)) return undefined;
    if (entry.started) return entry.started;
    const recovered = entry.recover?.(live);
    if (recovered && this.rootEntries.get(pid) === entry) {
      entry.started = recovered;
    }
    return entry.started;
  }

  startedOf(pid: number): string | undefined {
    return this.rootEntries.get(pid)?.started;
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
