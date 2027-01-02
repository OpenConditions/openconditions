/**
 * Work whose authority ended: it was refused and changed nothing. It stands
 * apart from what checks a permit, which needs the database's packages.
 */
export class WorkSuperseded extends Error {
  constructor(permit: { sourceId: string; attemptId: number }, what: string) {
    super(`${permit.sourceId}: attempt ${permit.attemptId} was superseded; ${what}`);
  }
}
