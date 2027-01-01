/**
 * The operator's erasure of a record (a GDPR request, a takedown) and its
 * lifting, as the federation service's command reaches them: see
 * {@link eraseRecord} of the storage package.
 */

export {
  type ErasureOutcome,
  eraseRecord,
  eraseRecordWithOrigins,
  liftRecord,
} from "@openconditions/storage";
