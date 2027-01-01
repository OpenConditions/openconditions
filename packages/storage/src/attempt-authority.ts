/**
 * The lease a piece of work `a` (a `source_poll_attempt` row) was admitted
 * under, as a condition on lease row `l`.
 */
const ATTEMPT_LEASE = `l.role = a.role AND l.incarnation = a.incarnation
   AND l.released_at IS NULL AND l.expires_at > clock_timestamp()`;

/**
 * The approval it was admitted under, as a condition on approval row `p`. A
 * baseline is the primary's whoever polls the source; any other work belongs to
 * the role the source is assigned to. None goes on for a source that is blocked
 * or that a peer speaks for.
 */
const ATTEMPT_APPROVAL = `p.source_id = a.source AND p.review IS NOT NULL AND p.blocked IS NULL
   AND conditions.source_is_own(a.source)
   AND p.epoch = a.approval_epoch AND p.generation = a.generation
   AND (a.purpose = 'baseline' OR p.delegated = (a.role = 'heavy'))`;

/**
 * Whether the running attempt aliased `a` still has the authority it was
 * admitted under. One that has not neither sends nor stores anything more, so
 * it stands for no work of its source, whatever its row says.
 */
export const ATTEMPT_AUTHORIZED = `(
  EXISTS (SELECT 1 FROM conditions.ingest_role_lease l WHERE ${ATTEMPT_LEASE})
  AND (a.approval_epoch IS NULL
       OR EXISTS (SELECT 1 FROM conditions.source_approval p WHERE ${ATTEMPT_APPROVAL})))`;
