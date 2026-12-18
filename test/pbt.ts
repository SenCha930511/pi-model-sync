export const DEFAULT_SEED =
  Number.isFinite(Number(process.env.PBT_SEED)) && process.env.PBT_SEED !== undefined && process.env.PBT_SEED !== ""
    ? Number(process.env.PBT_SEED) >>> 0
    : 0x5eed1234;

export class Rng {
  private state: number;

  constructor(seed: number = DEFAULT_SEED) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(): boolean {
    return this.next() < 0.5;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }

  string(alphabet: string, minLen: number, maxLen: number): string {
    const len = this.int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i += 1) {
      out += alphabet[Math.floor(this.next() * alphabet.length)]!;
    }
    return out;
  }

  array<T>(gen: () => T, minLen: number, maxLen: number): T[] {
    const len = this.int(minLen, maxLen);
    const out: T[] = [];
    for (let i = 0; i < len; i += 1) out.push(gen());
    return out;
  }
}

function formatFailure(name: string, seed: number, trial: number, value: unknown, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return new Error(`[PBT ${name} seed=0x${seed.toString(16)} trial=${trial}] counterexample=${serialized}\n${msg}`);
}

export function forall<T>(
  name: string,
  trials: number,
  gen: (rng: Rng) => T,
  prop: (val: T) => void,
  shrink?: (val: T) => T[],
): void {
  const rng = new Rng(DEFAULT_SEED);
  for (let trial = 0; trial < trials; trial += 1) {
    const sample = gen(rng);
    try {
      prop(sample);
    } catch (err) {
      let minimal = sample;
      let minimalErr = err;
      if (shrink) {
        let improved = true;
        for (let step = 0; improved && step < 40; step += 1) {
          improved = false;
          for (const candidate of shrink(minimal)) {
            try {
              prop(candidate);
            } catch (nextErr) {
              minimal = candidate;
              minimalErr = nextErr;
              improved = true;
              break;
            }
          }
        }
      }
      throw formatFailure(name, DEFAULT_SEED, trial, minimal, minimalErr);
    }
  }
}

export async function forallAsync<T>(
  name: string,
  trials: number,
  gen: (rng: Rng) => T,
  prop: (val: T) => Promise<void>,
  shrink?: (val: T) => T[],
): Promise<void> {
  const rng = new Rng(DEFAULT_SEED);
  for (let trial = 0; trial < trials; trial += 1) {
    const sample = gen(rng);
    try {
      await prop(sample);
    } catch (err) {
      let minimal = sample;
      let minimalErr = err;
      if (shrink) {
        let improved = true;
        for (let step = 0; improved && step < 40; step += 1) {
          improved = false;
          for (const candidate of shrink(minimal)) {
            try {
              await prop(candidate);
            } catch (nextErr) {
              minimal = candidate;
              minimalErr = nextErr;
              improved = true;
              break;
            }
          }
        }
      }
      throw formatFailure(name, DEFAULT_SEED, trial, minimal, minimalErr);
    }
  }
}
