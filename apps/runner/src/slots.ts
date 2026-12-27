export class SlotManager {
  private readonly maxTotal: number;
  private readonly maxPerProvider: number;
  private readonly now: () => number;
  private readonly activeByProvider = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private total = 0;

  constructor(options: { maxTotal: number; maxPerProvider: number; now?: () => number }) {
    this.maxTotal = options.maxTotal;
    this.maxPerProvider = options.maxPerProvider;
    this.now = options.now ?? Date.now;
  }

  tryAcquire(providerId: string): boolean {
    if (!this.hasCapacity() || !this.providerAvailable(providerId, this.now())) return false;
    this.activeByProvider.set(providerId, this.activeFor(providerId) + 1);
    this.total += 1;
    return true;
  }

  release(providerId: string): void {
    const active = this.activeFor(providerId);
    if (active === 0) return;

    if (active === 1) {
      this.activeByProvider.delete(providerId);
    } else {
      this.activeByProvider.set(providerId, active - 1);
    }
    this.total -= 1;
  }

  setCooldown(providerId: string, durationMs: number): void {
    if (durationMs > 0) {
      this.cooldownUntil.set(providerId, this.now() + durationMs);
    } else {
      this.cooldownUntil.delete(providerId);
    }
  }

  activeCount(): number {
    return this.total;
  }

  activeFor(providerId: string): number {
    return this.activeByProvider.get(providerId) ?? 0;
  }

  /** 追加で同時に取得できる総枠の残り。 */
  remainingTotal(): number {
    return Math.max(0, this.maxTotal - this.total);
  }

  /** provider ごとに追加で取得できる枠の残り（クールダウンは見ない）。 */
  remainingFor(providerId: string): number {
    return Math.max(0, this.maxPerProvider - this.activeFor(providerId));
  }

  availableProviders(providerIds: string[]): string[] {
    if (!this.hasCapacity()) return [];
    const now = this.now();
    return providerIds.filter((providerId) => this.providerAvailable(providerId, now));
  }

  hasCapacity(): boolean {
    return this.total < this.maxTotal;
  }

  private providerAvailable(providerId: string, now: number): boolean {
    const until = this.cooldownUntil.get(providerId);
    if (until !== undefined) {
      if (now < until) return false;
      this.cooldownUntil.delete(providerId);
    }
    return this.activeFor(providerId) < this.maxPerProvider;
  }
}
