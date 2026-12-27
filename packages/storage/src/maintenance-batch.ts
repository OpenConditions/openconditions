/** Every maintenance page must advance its cursor when work remains. */
export function maintenanceBatchSize(size = 500): number {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new RangeError("batchSize must be a positive safe integer");
  }
  return size;
}
