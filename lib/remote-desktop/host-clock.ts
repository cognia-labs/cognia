/**
 * Host times read on this device. The two wall clocks need not agree, so a Host
 * time is placed on the local monotonic clock by the quickest arrival so far.
 * The Host decides what has expired. This only tells a picture that is late
 * from one that comes from a Host whose clock is set differently.
 */
export class HostClock {
  private offset = Number.POSITIVE_INFINITY

  /** Something the Host made at its time `at` has just arrived. */
  observe(at: number): void {
    this.offset = Math.min(this.offset, performance.now() - at)
  }

  /** Milliseconds until the Host time `at`, negative once it has passed. */
  until(at: number): number {
    return at + this.offset - performance.now()
  }
}
