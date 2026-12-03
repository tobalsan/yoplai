/** Scope that fences every user at once, for operations such as a backup. */
export const EVERYONE = "*";

export type Hold = { ok: boolean; release(): void };

type Scope = { fenced: boolean; inFlight: number; waiters: Array<() => void> };

/**
 * Ingress fence. `enter` brackets one ingress from backend selection to admission
 * (or to the legacy handoff), never a whole streaming turn. `hold` fences new
 * entries and waits for those already in flight, so a flip never races an admission.
 * User ids never contain `*`, so EVERYONE cannot collide with a user.
 */
export class IngressFence {
  private readonly scopes = new Map<string, Scope>();

  private scope(key: string): Scope {
    let scope = this.scopes.get(key);
    if (!scope) this.scopes.set(key, scope = { fenced: false, inFlight: 0, waiters: [] });
    return scope;
  }

  private fenced(userId: string) {
    return this.scope(userId).fenced || this.scope(EVERYONE).fenced;
  }

  /** Waits while the user is fenced, then counts one in-flight section. Call the result once; extra calls do nothing. */
  async enter(userId: string): Promise<() => void> {
    while (this.fenced(userId)) {
      await new Promise<void>((resolve) => {
        const scope = this.scope(this.scope(userId).fenced ? userId : EVERYONE);
        scope.waiters.push(resolve);
      });
    }
    const scope = this.scope(userId);
    scope.inFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      scope.inFlight--;
    };
  }

  private inFlight(key: string) {
    if (key !== EVERYONE) return this.scope(key).inFlight;
    let total = 0;
    for (const scope of this.scopes.values()) total += scope.inFlight;
    return total;
  }

  /**
   * Fences new entries for the user, then waits up to `timeoutMs` for the entries
   * in flight. `ok` is false when they did not finish; the caller then calls `release`.
   * Waiting entries resume only on `release`.
   */
  async hold(userId: string, timeoutMs: number): Promise<Hold> {
    const scope = this.scope(userId);
    scope.fenced = true;
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight(userId) > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const ok = this.inFlight(userId) === 0;
    let released = false;
    return {
      ok,
      release: () => {
        if (released) return;
        released = true;
        scope.fenced = false;
        const waiters = scope.waiters.splice(0);
        for (const resolve of waiters) resolve();
      },
    };
  }
}

export const ingressFence = new IngressFence();
