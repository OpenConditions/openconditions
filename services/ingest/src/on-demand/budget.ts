/**
 * The most requests one read may cause, over every source, cell, page and retry
 * of it: a read over a wide area with many sources asks no more of publishers
 * than one over a small one.
 */
const MAX_REQUESTS_PER_READ = 128;

/** What one read may still ask of publishers. The cells it starts draw on it, those it joins do not. */
export class SearchBudget {
  #left: number;

  constructor(requests: number = MAX_REQUESTS_PER_READ) {
    this.#left = requests;
  }

  /** Takes `requests` if that many are left; else takes none and answers false. */
  take(requests: number): boolean {
    if (requests > this.#left) return false;
    this.#left -= requests;
    return true;
  }
}
